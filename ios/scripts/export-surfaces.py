"""Export only the constant, empty form comparison. No UI journeys or raw xcresults."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

CASE = "ConnectionSurfaceTests/testEmptyConnectionSurfaces()"
EXPECTED = {"light", "dark", "light-contrast", "dark-contrast"}


def export(result: Path, target: Path):
    with tempfile.TemporaryDirectory(dir=result.parent) as temp:
        private = Path(temp)
        subprocess.run(["xcrun", "xcresulttool", "export", "attachments", "--test-id", CASE,
                        "--path", result, "--output-path", private], check=True, stdout=subprocess.DEVNULL)
        items = json.loads((private / "manifest.json").read_text())
        images = {}
        for case in items:
            if case["testIdentifier"] != CASE:
                continue
            for item in case["attachments"]:
                label = re.match(r"Guanlan-surfaces-((?:light|dark)(?:-contrast)?)(?:_|$)",
                                 item.get("suggestedHumanReadableName", ""))
                if not label or item.get("isAssociatedWithFailure"):
                    continue
                path = (private / item["exportedFileName"]).resolve()
                if path.parent != private.resolve() or path.suffix.lower() != ".png":
                    raise ValueError("Invalid form attachment")
                images[label[1]] = path
        if images.keys() != EXPECTED:
            raise ValueError("Incomplete light, dark or increased contrast comparisons")
        target.mkdir(parents=True, exist_ok=True)
        for label, path in images.items():
            shutil.copyfile(path, target / (label + ".png"))


if __name__ == "__main__":
    export(Path(sys.argv[1]), Path(sys.argv[2]))
