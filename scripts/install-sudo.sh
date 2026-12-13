#!/usr/bin/env bash
# Pair one browser with the host. Run from a trusted admin checkout.
#   sudo bash scripts/install-sudo.sh --user anywhere --public-key <base64-SPKI> [--node-sha256 <trusted binary hash>]
#   sudo bash scripts/install-sudo.sh --uninstall
set -euo pipefail
umask 077

die() { echo "$*" >&2; exit 1; }
usage() { sed -n '2,4p' "$0" | cut -c3-; }
account=
key=
node_hash=
uninstall=no
while (($#)); do
  case "$1" in
    --user) [[ $# -ge 2 ]] || die "Missing service user"; account=$2; shift ;;
    --public-key) [[ $# -ge 2 ]] || die "Missing public key"; key=$2; shift ;;
    --node-sha256) [[ $# -ge 2 ]] || die "Missing Node SHA-256"; node_hash=$2; shift ;;
    --uninstall) uninstall=yes ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
[[ $EUID == 0 && -d /run/systemd/system ]] || die "Run as administrator on the Linux systemd host."
dir=/etc/capydesk-sudo
units=/etc/systemd/system
socket=capydesk-sudo.socket
service=capydesk-sudo@.service
[[ ! -L "$dir" && ! -L "$units/$socket" && ! -L "$units/$service" ]] || die "Unexpected symlink in installation paths."

stop_requests() {
  if [[ -f "$units/$socket" ]]; then
    systemctl stop "$socket"
    systemctl stop 'capydesk-sudo@*.service'
  fi
}

if [[ $uninstall == yes ]]; then
  [[ -z $key && -z $account && -z $node_hash ]] || die "Use --uninstall alone."
  stop_requests
  if [[ -f "$units/$socket" ]]; then systemctl disable "$socket"; fi
  rm -f -- "$units/$socket" "$units/$service" "$dir/host.json" "$dir/helper.mjs" "$dir/node"
  if [[ -d "$dir" ]]; then rmdir "$dir"; fi
  systemctl daemon-reload
  exit 0
fi

[[ $account =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*$ ]] && id "$account" >/dev/null && [[ $(id -u "$account") != 0 ]] \
  || die "Choose the unprivileged Linux user running CapyDesk."
[[ $key =~ ^[A-Za-z0-9+/]{122}==$ ]] || die "Copy the full device public key from Agent settings."
helper=$(cd "$(dirname "$0")" && pwd -P)/capydesk-sudo.mjs
[[ -f "$helper" ]] || die "Missing capydesk-sudo.mjs."
node_path=$(readlink -f "$(command -v node)") || die "Node.js 22.19 or newer is required."
[[ $node_path =~ ^/[A-Za-z0-9_./-]+$ && -f $node_path && -x $node_path ]] || die "Use a system Node.js installation."
stage=$(mktemp -d /etc/.capydesk-sudo.XXXXXX)
trap 'rm -rf -- "$stage"' EXIT
# Prefer a system installation. If the host's Node is user-managed, verify
# a private copy BEFORE running it, including during public-key validation.
parent=$node_path
runtime=$node_path
while [[ $parent != / ]]; do
  if [[ $(stat -c '%u' "$parent") != 0 ]] || (( (8#$(stat -c '%a' "$parent") & 022) != 0 )); then
    # SHA-256 of bin/node from the official node-v22.23.5-linux-x64.tar.xz.
    node_hash=${node_hash:-2f822d544601dfff107f57d945b649d15c5bf6302595735a6bd9cdc7ee9669bd}
    [[ $node_hash =~ ^[0-9a-f]{64}$ ]] || die "Invalid SHA-256."
    install -o root -g root -m 700 "$node_path" "$stage/node"
    printf '%s  %s\n' "$node_hash" "$stage/node" | sha256sum -c --status - \
      || die "Use a root-owned system Node or supply --node-sha256 from a verified distribution's bin/node."
    node_path=$stage/node
    runtime=$dir/node
    break
  fi
  parent=$(dirname "$parent")
done

install -o root -g root -m 600 "$helper" "$stage/helper.mjs"
# Validate before interrupting a previous pairing. Each registration changes
# the host identifier and invalidates pending requests from the previous one.
(
  cd "$stage"
  /usr/bin/env -i PATH=/usr/bin:/bin "$node_path" --input-type=module - "$key" > host.json <<'NODE'
import { randomBytes } from "node:crypto";
import { approvalKey } from "./helper.mjs";
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) throw new Error("Use Node.js 22.19 or later.");
const publicKey = process.argv[2];
const key = approvalKey(publicKey);
if (key.export({ type: "spki", format: "der" }).toString("base64") !== publicKey) throw new Error("Invalid device key.");
const hostId = randomBytes(16).toString("hex");
console.log(JSON.stringify({ hostId, publicKey }));
console.error("Host ID: " + hostId);
NODE
)

cat > "$stage/$socket" <<UNIT
[Unit]
Description=CapyDesk one-time administrator approval socket

[Socket]
ListenStream=/run/capydesk-sudo.sock
Accept=yes
SocketUser=$account
SocketMode=0600
MaxConnections=4
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
UNIT
cat > "$stage/$service" <<UNIT
[Unit]
Description=CapyDesk signed administrator command

[Service]
Type=exec
User=root
WorkingDirectory=/
ExecStart=$runtime $dir/helper.mjs
StandardInput=socket
StandardOutput=journal
StandardError=journal
KillMode=control-group
RuntimeMaxSec=13min
TimeoutStopSec=5s
UMask=0077
UNIT

stop_requests
install -d -o root -g root -m 700 "$dir"
if [[ -f "$stage/node" ]]; then
  mv -fT -- "$stage/node" "$dir/node"
elif [[ $runtime != "$dir/node" && -f "$dir/node" ]]; then
  unlink "$dir/node"
fi
for file in host.json helper.mjs; do
  mv -fT -- "$stage/$file" "$dir/$file"
done
for unit in "$socket" "$service"; do
  chmod 644 "$stage/$unit"
  mv -fT -- "$stage/$unit" "$units/$unit"
done
systemctl daemon-reload
systemctl enable --now "$socket"
systemctl is-active --quiet "$socket"
echo "Paired the browser for CapyDesk ($account). Every command requires a fresh signature."
