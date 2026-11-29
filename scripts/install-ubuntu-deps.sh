#!/usr/bin/env bash
# Install the system packages CapyDesk needs on Ubuntu / Debian.
#
#   sudo ./scripts/install-ubuntu-deps.sh            # Xfce desktop (default)
#   sudo ./scripts/install-ubuntu-deps.sh --minimal  # Openbox + xterm, much smaller
#   sudo ./scripts/install-ubuntu-deps.sh --chrome   # also Google Chrome, for the agents' browser tools
#
# Everything here renders on the CPU: Xvfb keeps the framebuffer in RAM and
# Mesa's llvmpipe driver provides software OpenGL. No GPU is required.
#
# --chrome (optional, combines with --minimal) adds Google's apt repository
# (https://dl.google.com/linux/chrome/deb/, signed with Google's key, kept in
# /etc/apt/keyrings/google-chrome.gpg) and installs google-chrome-stable. The
# agents' browser tools (browser_navigate, …) need a Chrome or Chromium that
# is not a snap: Ubuntu's own chromium package is a snap, which doesn't run in
# containers. Google builds Chrome for amd64 only; elsewhere install a deb
# Chromium yourself and set CAPYDESK_BROWSER to it. Without any of them the
# agents simply have no browser tools.
set -euo pipefail

usage() { sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; }

desktop=xfce
chrome=no
for arg in "$@"; do
  case "${arg}" in
    --xfce) desktop=xfce ;;
    --minimal) desktop=openbox ;;
    --chrome) chrome=yes ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown option: ${arg}" >&2; usage >&2; exit 1 ;;
  esac
done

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

install_chrome() {
  local arch
  arch=$(dpkg --print-architecture)
  if [[ ${arch} != amd64 ]]; then
    echo "Google Chrome is built for amd64 only (this machine is ${arch}); not installing it." >&2
    echo "Install a Chromium that is not a snap and set CAPYDESK_BROWSER to it for the browser tools." >&2
    return 0
  fi
  echo "Installing Google Chrome from Google's apt repository"
  apt-get install -y --no-install-recommends ca-certificates curl gnupg
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor --yes -o /etc/apt/keyrings/google-chrome.gpg
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
    > /etc/apt/sources.list.d/google-chrome.list
  apt-get update
  apt-get install -y google-chrome-stable
}
if [[ ${chrome} == yes ]]; then
  install_chrome
fi

echo
echo "Done. Next steps:"
echo "  npm install"
echo "  npm run desktop:doctor   # checks what is installed"
echo "  npm run dev              # then open http://localhost:3000"
