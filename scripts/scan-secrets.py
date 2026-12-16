"""Check tracked paths and contents without printing matched values (no dependencies)."""
from pathlib import Path
import re
import subprocess
import sys

PRIVATE_PATH = re.compile(
    r"(?:^|/)(?:\.env(?:\..*)?|.*\.(?:pem|har|pcap)|config\.local\.json|\.pansub-token|"
    r"local-secrets\.js|\.e2e-live\.json|(?:\.e2e-profile|\.dev-logs|android)/.*)$", re.I
)
PATTERNS = {
    "private key": rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
    "provider key": rb"\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|hf_|npm_)[a-zA-Z0-9_-]{20,}",
    "AWS access ID": rb"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
    "environment credential": rb"(?m)^(?:export )?[A-Z_]*(?:KEY|PASSWORD|TOKEN|SECRET)=[A-Za-z0-9_+./=-]{16,}",
    "JWT": rb"\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}",
    "authorization": rb"(?i)\b(?:bearer|basic)\s+[\w.+/=-]{20,}",
    "credential literal": rb"""(?i)(?:api[_-]?key|password|access[_-]?token|secret|config_token|backendToken)["']?\s*[:=]\s*["'][a-z0-9_+./=-]{20,}""",
}


def scan(path, content):
    if PRIVATE_PATH.search(path) and Path(path).name != ".env.example":
        yield "sensitive path", 0
    for name, pattern in PATTERNS.items():
        for match in re.finditer(pattern, content):
            yield name, content.count(b"\n", 0, match.start()) + 1


def main():
    paths = subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0")[:-1]
    count = 0
    for name in paths:
        path = Path(name)
        if path.is_symlink() or not path.is_file():
            continue
        for issue, line in scan(name, path.read_bytes()):
            print(f"{name!r}:{line} possible {issue}")
            count += 1
    print(f"Checked {len(paths)} tracked paths, {count} findings.")
    return int(count > 0)


if __name__ == "__main__":
    sys.exit(main())
