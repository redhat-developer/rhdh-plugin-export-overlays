#!/usr/bin/env python3

import os
import sys
from pathlib import Path


args = sys.argv[1:]
# The test asserts which Podman operation was reached before a guard stopped the script.
with Path(os.environ["CALL_LOG"]).open("a") as log:
    log.write(" ".join(args[:2] if args[:2] == ["image", "inspect"] else args[:1]) + "\n")

if args[0] == "pull":
    # The Bash script pipes pull output through grep; a line keeps that pipeline successful.
    print("Pulled")
elif args[:2] == ["image", "inspect"]:
    # Test-controlled ONBUILD instructions exercise the base-image guard.
    print(os.environ["IMAGE_INSPECT"])
elif args[0] == "inspect":
    # The label supplies the test's plugin path to the COPY-path guard.
    print(os.environ["PLUGIN_LABEL"])
elif args[0] == "create":
    # A safe path reaches container creation; later calls only need a placeholder ID.
    print("test-cid")
elif args[0] == "cp":
    # No bundles are present, so the script skips nyc, build, and push in the positive test.
    raise SystemExit(1)
elif args[0] == "rm":
    # Let the script clean up the placeholder container after skipping both bundles.
    pass
else:
    # Fail loudly if the script unexpectedly reaches another operation, especially build/push.
    raise SystemExit("unexpected podman call")
