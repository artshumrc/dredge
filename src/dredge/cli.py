from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .codegen import write_client
from .compiler import (
    BROTLI_MAX_QUALITY,
    BROTLI_MIN_QUALITY,
    BROTLI_QUALITY,
    DELIVERY_MODES,
    BuildError,
    compile_site,
    format_payload_report,
    validate_config,
)
from .runtime_assets import install_runtime_assets

_COMMAND_HELP = {
    "install": "Install the browser runtime into output_dir without recompiling",
}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="dredge")
    subparsers = parser.add_subparsers(dest="command", required=True)

    for command in ("validate", "compile", "codegen", "install"):
        command_parser = subparsers.add_parser(command, help=_COMMAND_HELP.get(command))
        command_parser.add_argument(
            "-c",
            "--config",
            default="dredge.config.json",
            help="Path to dredge.config.json",
        )
        if command in {"compile", "install"}:
            command_parser.add_argument(
                "--precompress",
                dest="precompress_assets",
                action="store_true",
                help=(
                    "Write .br/.gz sidecars beside each runtime asset, for hosts "
                    "that serve precompressed responses from disk (nginx "
                    "brotli_static, Caddy); hosts that compress on the fly "
                    "ignore them"
                ),
            )
        if command == "compile":
            command_parser.add_argument(
                "--metrics-json",
                type=Path,
                help="Write compiler timing and progress metrics to this JSON file",
            )
            command_parser.add_argument(
                "--variants-json",
                type=Path,
                help=(
                    "Write the term variant pairings this build produced to "
                    "this JSON file, for auditing what search will do"
                ),
            )
            command_parser.add_argument(
                "--brotli-quality",
                type=int,
                choices=range(BROTLI_MIN_QUALITY, BROTLI_MAX_QUALITY + 1),
                default=BROTLI_QUALITY,
                metavar=f"{BROTLI_MIN_QUALITY}-{BROTLI_MAX_QUALITY}",
                help=(
                    "Brotli quality for the compressed search database "
                    f"(default: {BROTLI_QUALITY})"
                ),
            )
            command_parser.add_argument(
                "--delivery",
                choices=DELIVERY_MODES,
                default=None,
                help="Delivery mode, overriding the config's delivery.mode",
            )
            command_parser.add_argument(
                "--no-runtime-assets",
                dest="runtime_assets",
                action="store_false",
                help=(
                    "Skip installing the browser runtime (worker, client, wasm) "
                    "into output_dir"
                ),
            )
            command_parser.add_argument(
                "--jobs",
                type=int,
                default=None,
                metavar="N",
                help=(
                    "Number of extraction worker processes "
                    "(default: number of CPU cores; use 1 for serial extraction)"
                ),
            )

    synth_parser = subparsers.add_parser(
        "synth",
        help="Generate a deterministic synthetic site for stress testing",
    )
    synth_parser.add_argument(
        "root", type=Path, help="Directory to generate the site and config into"
    )
    synth_parser.add_argument(
        "-n", "--count", type=int, default=1_000, help="Number of pages to generate"
    )
    synth_parser.add_argument(
        "--seed", type=int, default=1, help="Deterministic generation seed"
    )
    synth_parser.add_argument(
        "--shard-size",
        type=int,
        default=1_000,
        help="Pages per subdirectory shard",
    )

    args = parser.parse_args(argv)

    if args.command == "synth":
        from .synthetic import generate_site

        site = generate_site(
            args.root,
            count=args.count,
            seed=args.seed,
            shard_size=args.shard_size,
        )
        print(f"generated {site.page_count} pages")
        print(f"source: {site.source_dir}")
        print(f"config: {site.config_path}")
        return 0

    config_path = Path(args.config)

    try:
        if args.command == "validate":
            config = validate_config(config_path)
            print(f"valid: {config.path}")
            return 0

        if args.command == "install":
            config = validate_config(config_path)
            paths = install_runtime_assets(
                config.output_dir, precompress=args.precompress_assets
            )
            print(f"runtime assets: {len(paths)} files in {config.output_dir}")
            return 0

        if args.command == "codegen":
            config = validate_config(config_path)
            client_path = write_client(config, require_output=True)
            print(f"client: {client_path}")
            return 0

        result = compile_site(
            config_path,
            metrics_json_path=args.metrics_json,
            variants_json_path=args.variants_json,
            progress_stream=sys.stderr,
            brotli_quality=args.brotli_quality,
            jobs=args.jobs,
            runtime_assets=args.runtime_assets,
            precompress_assets=args.precompress_assets,
            delivery_mode=args.delivery,
        )
        for warning in result.warnings:
            print(f"warning[{warning.code}]: {warning.message}", file=sys.stderr)
        print(f"compiled {result.page_count} pages")
        print(f"database: {result.db_path}")
        if result.compressed_db_path is not None:
            print(f"compressed: {result.compressed_db_path}")
        print(f"manifest: {result.manifest_path}")
        if args.metrics_json is not None:
            print(f"metrics: {args.metrics_json}")
        if args.variants_json is not None:
            print(f"term variants: {args.variants_json}")
        if result.client_path is not None:
            print(f"client: {result.client_path}")
        if result.asset_paths:
            print(f"runtime assets: {len(result.asset_paths)} files")
        print(format_payload_report(result.metrics["payload_report"]))
        return 0
    except BuildError as error:
        print(f"error[{error.code}]: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
