"""Lazy delivery packaging: the Boot Brain, front-coded vocabulary, and Pack Artifact.

Runs on the finalized, optimized database, whose FTS5 index is one segment.
The Boot Brain keeps everything but the FTS5 leaf blocks; those ship as
Brotli chunks in the Pack Artifact for the Runtime to fetch by HTTP Range and
hydrate back into ``documents_fts_data``.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
import struct
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO

import brotli

from .compiler import BuildError, _brotli_compress_file, _sha256_file

PACK_FORMAT_VERSION = 1
FUZZY_PREFIX_CODEPOINTS = 2
LEAF_WHERE = "id > 10 AND ((id >> 32) & 31) = 0"
SEGID_SHIFT = 37
FTS_MAIN_PREFIX = b"0"
OFFSETS_UINT32 = 0
OFFSETS_UINT64 = 1


@dataclass(frozen=True)
class LazyArtifacts:
    section: dict[str, Any]
    brain_path: Path
    pack_path: Path
    offsets_path: Path
    vocab_path: Path
    vocab_terms: int
    fuzzy_terms: int
    fuzzy_index_bytes: int | None


def build_lazy_artifacts(
    db_path: Path,
    output_dir: Path,
    work_dir: Path,
    *,
    vocab_mode: str,
    chunk_blocks: int,
    quality: int,
) -> LazyArtifacts:
    connection = sqlite3.connect(f"file:{db_path}?mode=ro&immutable=1", uri=True)
    try:
        segid, max_pg = _leaf_layout(connection)
        boot_vocab, buckets = _encode_vocabulary(connection, vocab_mode)
        pack_temp = work_dir / "fts.pack"
        with pack_temp.open("wb") as pack:
            chunk_offsets = _write_fts_chunks(
                connection,
                pack,
                max_pg=max_pg,
                chunk_blocks=chunk_blocks,
                quality=quality,
            )
            fts_length = chunk_offsets[-1]
            fuzzy_index: dict[str, list[int]] = {}
            position = fts_length
            for prefix, coder in buckets:
                compressed = brotli.compress(coder.to_bytes(), quality=quality)
                pack.write(compressed)
                fuzzy_index[prefix] = [position, len(compressed)]
                position += len(compressed)
        pack_bytes = position
    finally:
        connection.close()

    pack_sha256 = _sha256_file(pack_temp)
    pack_path = output_dir / f"fts.{pack_sha256}.pack"
    pack_temp.replace(pack_path)

    offsets_format = OFFSETS_UINT64 if pack_bytes > 0xFFFFFFFF else OFFSETS_UINT32
    width = "Q" if offsets_format == OFFSETS_UINT64 else "I"
    offsets_payload = bytes([offsets_format]) + struct.pack(
        f"<{len(chunk_offsets)}{width}", *chunk_offsets
    )
    offsets_path, offsets_sha256 = _write_hashed(
        output_dir, "offsets", "bin.br", offsets_payload, quality
    )
    vocab_path, vocab_sha256 = _write_hashed(
        output_dir, "vocab", "fc.br", boot_vocab.to_bytes(), quality
    )

    brain_path = _build_boot_brain(db_path, work_dir / "brain.db", pack_sha256)
    brain_sha256 = _sha256_file(brain_path)
    brain_compressed_path = output_dir / f"brain.{brain_sha256}.db.br"
    _brotli_compress_file(brain_path, brain_compressed_path, quality=quality)

    section: dict[str, Any] = {
        "pack_format_version": PACK_FORMAT_VERSION,
        "brain_file": brain_compressed_path.name,
        "brain_sha256": brain_sha256,
        "brain_bytes": brain_path.stat().st_size,
        "brain_compressed_bytes": brain_compressed_path.stat().st_size,
        "brain_compression": "brotli",
        "vocab_file": vocab_path.name,
        "vocab_sha256": vocab_sha256,
        "vocab_mode": vocab_mode,
        "pack_file": pack_path.name,
        "pack_bytes": pack_bytes,
        "offsets_file": offsets_path.name,
        "offsets_sha256": offsets_sha256,
        "fts": {
            "segid": segid,
            "max_pg": max_pg,
            "blocks_per_chunk": chunk_blocks,
            "chunk_count": len(chunk_offsets) - 1,
            "pack_offset": 0,
            "pack_length": fts_length,
        },
    }
    fuzzy_index_bytes = None
    if vocab_mode == "split":
        index_json = json.dumps(
            fuzzy_index, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        index_path, index_sha256 = _write_hashed(
            output_dir, "fuzzy-index", "json.br", index_json.encode("utf-8"), quality
        )
        fuzzy_index_bytes = index_path.stat().st_size
        section["fuzzy_buckets"] = {
            "index_file": index_path.name,
            "index_sha256": index_sha256,
            "pack_offset": fts_length,
            "pack_length": pack_bytes - fts_length,
        }

    return LazyArtifacts(
        section=section,
        brain_path=brain_path,
        pack_path=pack_path,
        offsets_path=offsets_path,
        vocab_path=vocab_path,
        vocab_terms=boot_vocab.count,
        fuzzy_terms=sum(coder.count for _, coder in buckets),
        fuzzy_index_bytes=fuzzy_index_bytes,
    )


def hydrate_terms(
    connection: sqlite3.Connection, terms: Iterable[str], artifacts: LazyArtifacts
) -> None:
    """Hydrate the leaf chunks FTS5 reads for ``terms`` into a Boot Brain copy."""
    fts = artifacts.section["fts"]
    chunk_ids = sorted(
        {
            chunk_id
            for term in terms
            for chunk_id in _term_chunk_ids(connection, term, fts)
        }
    )
    offsets = _read_chunk_offsets(artifacts.offsets_path.read_bytes())
    rows: list[tuple[int, bytes]] = []
    with artifacts.pack_path.open("rb") as pack:
        for chunk_id in chunk_ids:
            pack.seek(fts["pack_offset"] + offsets[chunk_id])
            payload = brotli.decompress(
                pack.read(offsets[chunk_id + 1] - offsets[chunk_id])
            )
            rows.extend(
                ((fts["segid"] << SEGID_SHIFT) | pgno, block)
                for pgno, block in _decode_chunk(payload)
            )
    connection.executemany(
        "INSERT OR IGNORE INTO documents_fts_data (id, block) VALUES (?, ?)", rows
    )
    connection.executemany(
        "INSERT OR IGNORE INTO dredge_hydrated_chunks (chunk_id) VALUES (?)",
        [(chunk_id,) for chunk_id in chunk_ids],
    )
    connection.commit()


def _read_chunk_offsets(compressed: bytes) -> tuple[int, ...]:
    payload = brotli.decompress(compressed)
    width = "Q" if payload[0] == OFFSETS_UINT64 else "I"
    count = (len(payload) - 1) // struct.calcsize(f"<{width}")
    return struct.unpack_from(f"<{count}{width}", payload, 1)


def _decode_chunk(payload: bytes) -> Iterator[tuple[int, bytes]]:
    (block_count,) = struct.unpack_from("<H", payload, 0)
    position = 2
    for _ in range(block_count):
        pgno, length = struct.unpack_from("<II", payload, position)
        position += 8
        yield pgno, payload[position : position + length]
        position += length


class _FrontCoder:
    def __init__(self) -> None:
        self.count = 0
        self._body = bytearray()
        self._previous = b""

    def add(self, term: bytes, doc_freq: int) -> None:
        prefix = 0
        limit = min(len(term), len(self._previous))
        while prefix < limit and term[prefix] == self._previous[prefix]:
            prefix += 1
        # Back off to a code point boundary so every suffix decodes as UTF-8.
        while 0 < prefix < len(term) and (term[prefix] & 0xC0) == 0x80:
            prefix -= 1
        suffix = term[prefix:]
        self._body += (
            _varint(prefix) + _varint(len(suffix)) + suffix + _varint(doc_freq)
        )
        self._previous = term
        self.count += 1

    def to_bytes(self) -> bytes:
        return struct.pack("<I", self.count) + self._body


def _varint(value: int) -> bytes:
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _encode_vocabulary(
    connection: sqlite3.Connection, vocab_mode: str
) -> tuple[_FrontCoder, list[tuple[str, _FrontCoder]]]:
    boot = _FrontCoder()
    buckets: list[tuple[str, _FrontCoder]] = []
    connection.execute(
        "CREATE VIRTUAL TABLE temp.dredge_lazy_vocab USING "
        "fts5vocab('main', 'documents_fts', 'row')"
    )
    try:
        for term, doc_freq in connection.execute(
            "SELECT term, doc FROM temp.dredge_lazy_vocab ORDER BY term"
        ):
            encoded = term.encode("utf-8")
            if (
                vocab_mode == "split"
                and doc_freq == 1
                and len(term) >= FUZZY_PREFIX_CODEPOINTS
            ):
                prefix = term[:FUZZY_PREFIX_CODEPOINTS]
                if not buckets or buckets[-1][0] != prefix:
                    buckets.append((prefix, _FrontCoder()))
                buckets[-1][1].add(encoded, doc_freq)
            else:
                boot.add(encoded, doc_freq)
    finally:
        connection.execute("DROP TABLE temp.dredge_lazy_vocab")
    return boot, buckets


def _leaf_layout(connection: sqlite3.Connection) -> tuple[int, int]:
    segids, segid, max_pg = connection.execute(
        f"SELECT COUNT(DISTINCT id >> {SEGID_SHIFT}), MIN(id >> {SEGID_SHIFT}), "
        f"MAX(id & 0xFFFFFFFF) FROM documents_fts_data WHERE {LEAF_WHERE}"
    ).fetchone()
    if segids > 1:
        raise BuildError(
            "LAZY_PACKAGING_FAILED",
            f"full-text index has {segids} segments after optimize; expected one",
        )
    if not segids:
        return 0, 0
    return int(segid), int(max_pg)


def _write_fts_chunks(
    connection: sqlite3.Connection,
    pack: BinaryIO,
    *,
    max_pg: int,
    chunk_blocks: int,
    quality: int,
) -> list[int]:
    chunk_count = -(-max_pg // chunk_blocks)
    offsets = [0]
    blocks = connection.execute(
        f"SELECT id & 0xFFFFFFFF, block FROM documents_fts_data WHERE {LEAF_WHERE} ORDER BY id"
    )
    pending = next(blocks, None)
    for chunk_id in range(chunk_count):
        last_pgno = (chunk_id + 1) * chunk_blocks
        records = bytearray()
        block_count = 0
        while pending is not None and pending[0] <= last_pgno:
            pgno, block = pending
            records += struct.pack("<II", pgno, len(block)) + block
            block_count += 1
            pending = next(blocks, None)
        compressed = brotli.compress(
            struct.pack("<H", block_count) + records, quality=quality
        )
        pack.write(compressed)
        offsets.append(offsets[-1] + len(compressed))
    return offsets


def _build_boot_brain(db_path: Path, brain_path: Path, pack_sha256: str) -> Path:
    shutil.copyfile(db_path, brain_path)
    connection = sqlite3.connect(brain_path)
    try:
        connection.execute(f"DELETE FROM documents_fts_data WHERE {LEAF_WHERE}")
        connection.execute(
            "CREATE TABLE dredge_hydrated_chunks (chunk_id INTEGER PRIMARY KEY) WITHOUT ROWID"
        )
        # Makes brain_sha256, the Runtime's OPFS key, change whenever the pack does.
        connection.execute("CREATE TABLE dredge_lazy_pack (pack_sha256 TEXT NOT NULL)")
        connection.execute("INSERT INTO dredge_lazy_pack VALUES (?)", (pack_sha256,))
        connection.commit()
        connection.execute("VACUUM")
    finally:
        connection.close()
    return brain_path


def _term_chunk_ids(
    connection: sqlite3.Connection, term: str, fts: dict[str, Any]
) -> range:
    if not fts["max_pg"]:
        return range(0)
    key = FTS_MAIN_PREFIX + term.encode("utf-8")
    floor = connection.execute(
        "SELECT pgno FROM documents_fts_idx WHERE segid = ? AND term <= ? "
        "ORDER BY term DESC LIMIT 1",
        (fts["segid"], key),
    ).fetchone()
    ceiling = connection.execute(
        "SELECT pgno FROM documents_fts_idx WHERE segid = ? AND term > ? "
        "ORDER BY term LIMIT 1",
        (fts["segid"], key),
    ).fetchone()
    # The idx pgno column packs a dlidx flag into its low bit.
    first = floor[0] >> 1 if floor else 1
    last = ceiling[0] >> 1 if ceiling else fts["max_pg"]
    blocks = fts["blocks_per_chunk"]
    return range((first - 1) // blocks, (last - 1) // blocks + 1)


def _write_hashed(
    output_dir: Path, stem: str, suffix: str, payload: bytes, quality: int
) -> tuple[Path, str]:
    sha256 = hashlib.sha256(payload).hexdigest()
    path = output_dir / f"{stem}.{sha256}.{suffix}"
    path.write_bytes(brotli.compress(payload, quality=quality))
    return path, sha256
