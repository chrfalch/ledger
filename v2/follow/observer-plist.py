"""Print the user LaunchAgent for a private, already provisioned Ledger host."""
from pathlib import Path
import plistlib
import sys

root = Path(sys.argv[1]).resolve(strict=True)
node = Path(sys.argv[2]).resolve(strict=True)
args = [node, root / 'server/observer.mjs', root / 'data/planning.sqlite', root / 'data/pr-inbox.sqlite']
if not all(path.is_file() for path in args):
    sys.exit('Provision Node, observer bundle and both databases first')
plistlib.dump(dict(
    Label='local.ledger-v2.observer',
    ProgramArguments=list(map(str, args)),
    WorkingDirectory=str(root),
    EnvironmentVariables=dict(PATH='/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', GH_PROMPT_DISABLED='1'),
    RunAtLoad=True, StartInterval=60, Umask=0o077,
    StandardErrorPath=str(root / 'observer.log'),
), sys.stdout.buffer)
