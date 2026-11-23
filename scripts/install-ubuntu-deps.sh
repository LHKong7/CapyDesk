#!/usr/bin/env bash
# Install the system packages CapyDesk needs on Ubuntu / Debian.
#
#   sudo ./scripts/install-ubuntu-deps.sh            # Xfce desktop (default)
#   sudo ./scripts/install-ubuntu-deps.sh --minimal  # Openbox + xterm, much smaller
#
# Everything here renders on the CPU: Xvfb keeps the framebuffer in RAM and
# Mesa's llvmpipe driver provides software OpenGL. No GPU is required.
set -euo pipefail

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; }

desktop=xfce
case "${1:-}" in
  "" | --xfce) ;;
  --minimal) desktop=openbox ;;
  -h | --help) usage; exit 0 ;;
  *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
esac

if [[ ${EUID} -ne 0 ]]; then
  echo "Please run as root: sudo $0 $*" >&2
  exit 1
fi
if ! command -v apt-get >/dev/null 2>&1; then
  echo "This script supports apt-based systems (Ubuntu/Debian) only." >&2
  exit 1
fi

packages=(
  xvfb             # virtual X server, CPU framebuffer
  x11vnc           # VNC server for that framebuffer
  dbus-x11         # dbus-launch: session bus for desktop apps
  libgl1-mesa-dri  # llvmpipe software OpenGL
  xauth
  xterm            # fallback terminal / session
  fonts-dejavu-core
  fonts-wqy-microhei  # CJK glyphs, so Chinese text renders on the desktop
  # agent tools
  tmux             # the visible "Agent Terminal" where the agent's commands run
  xdotool          # mouse and keyboard control
  imagemagick      # screenshots for the agent
  bubblewrap       # sandbox for shell commands of agents kept to their workspaces
  poppler-utils    # pdftotext/pdfinfo: read_document reads PDFs with them
)
if [[ ${desktop} == xfce ]]; then
  packages+=(xfce4 xfce4-terminal)
else
  packages+=(openbox)
fi

echo "Installing: ${packages[*]}"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends "${packages[@]}"

echo
echo "Done. Next steps:"
echo "  npm install"
echo "  npm run dev        # then open http://localhost:3000"
