#!/usr/bin/env bash
# Let CapyDesk agents drive a browser with browser-harness, through a browser
# gate (docs/browser-gate-design.md): browser-harness in /opt/browser-harness
# and the bh command. Then set an agent's 浏览器 to browser-harness in its
# settings, and CapyDesk runs its gate. With an agent id, the gate is a
# systemd service instead, capydesk-browser-gate@<agent id>, run outside CapyDesk.
#
#   sudo ./scripts/install-browser-gate.sh                    # install browser-harness and bh
#   sudo ./scripts/install-browser-gate.sh <agent id>         # … and enable the agent's gate service
#   sudo ./scripts/install-browser-gate.sh <agent id> --now   # … and (re)start it now
#   ./scripts/install-browser-gate.sh <agent id> --print      # only show the unit it would write
#
#   --user USER      the user CapyDesk runs as (default: the user who ran sudo)
#   --node PATH      the node to run (default: the one the user's shell finds)
#   --env-file FILE  CapyDesk's settings (default /etc/capydesk/capydesk.env, from
#                    scripts/install-service.sh; none is fine)
#   --python PATH    a Python 3.11 or newer for browser-harness (default: the newest found;
#                    without one, uv installs Python 3.12 into /opt/browser-harness-python)
#
# BROWSER_HARNESS_VERSION picks the browser-harness release (default 0.1.15);
# try a new one on a test agent first. The agent needs a workspace boundary,
# bubblewrap and a Chrome (scripts/install-ubuntu-deps.sh --chrome): the gate
# checks when it starts and says why it won't run (in the agent's settings, or its log).
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true # bash 5.2: no special `&` in ${a//x/y}

usage() { sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; }
die() { echo "$*" >&2; exit 1; }
warn() { echo "Warning: $*" >&2; }

dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
template="${dir}/scripts/capydesk-browser-gate@.service"
invocation="$0 $*"
version="${BROWSER_HARNESS_VERSION:-0.1.15}"
venv=/opt/browser-harness
uv_python_dir=/opt/browser-harness-python
agent=""
user=""
user_given=no
node=""
python=""
env_file=/etc/capydesk/capydesk.env
now=no
print=no

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) [[ $# -ge 2 ]] || die "--user needs a user name."; user="$2"; user_given=yes; shift ;;
    --node) [[ $# -ge 2 ]] || die "--node needs a path."; node="$2"; shift ;;
    --env-file) [[ $# -ge 2 ]] || die "--env-file needs a path."; env_file="$2"; shift ;;
    --python) [[ $# -ge 2 ]] || die "--python needs a path."; python="$2"; shift ;;
    --now) now=yes ;;
    --print) print=yes ;;
    -h | --help) usage; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    *) [[ -z ${agent} ]] || die "One agent at a time (got ${agent} and $1)."; agent="$1" ;;
  esac
  shift
done

[[ ${version} =~ ^[0-9]+(\.[0-9]+)*[a-z0-9.+-]*$ ]] || die "Not a version: ${version}"
if [[ -z ${agent} ]]; then
  [[ ${now} == no && ${print} == no ]] || die "--now and --print are for an agent's gate service: name the agent."
else
  # The agent id rule of lib/agent/agent-config.ts.
  [[ ${agent} =~ ^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$ ]] || die "Not an agent id: ${agent} (the id is in the agent's settings, not its name)."
  [[ ${agent} != main ]] || die "The default agent can't have a browser gate: its files aren't kept apart from CapyDesk's. Create an agent for the browser."
  [[ -f ${template} ]] || die "Missing ${template}."
  [[ ${env_file} == /* ]] || die "--env-file needs an absolute path."
fi
service="capydesk-browser-gate@${agent}.service"

# --- Who runs the gate service (as scripts/install-service.sh) -----------------

unit=""
if [[ -n ${agent} ]]; then
  if [[ -z ${user} ]]; then
    if [[ ${EUID} -eq 0 ]]; then user="${SUDO_USER:-}"; else user=$(id -un); fi
  fi
  if [[ -z ${user} || (${user} == root && ${user_given} == no) ]]; then
    die "Run this with sudo as the user CapyDesk runs as, or name it with --user."
  fi
  id "${user}" >/dev/null 2>&1 || die "No such user: ${user}"

  # The user's node: their login shell's PATH, then their interactive shell's
  # (nvm sets it up in ~/.bashrc), then root's.
  find_node() {
    if [[ ${EUID} -ne 0 ]]; then
      command -v node || true
      return
    fi
    local home flags found
    home=$(getent passwd "${user}" | cut -d: -f6)
    for flags in -lc -ic; do
      found=$(cd / && runuser -u "${user}" -- env -i HOME="${home}" USER="${user}" LOGNAME="${user}" TERM=dumb \
        PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
        bash "${flags}" 'command -v node' </dev/null 2>/dev/null | tail -n 1) || true
      if [[ ${found} == /* && -x ${found} ]]; then
        echo "${found}"
        return
      fi
    done
    command -v node || true
  }

  [[ -n ${node} ]] || node=$(find_node)
  [[ -n ${node} ]] || die "Can't find node for ${user}; name it with --node /path/to/node."
  [[ ${node} == /* && -x ${node} ]] || die "Not an executable with an absolute path: ${node}"

  # systemd would read these characters as quoting or specifiers.
  bad=$'[[:space:]%"\'\\\\$]'
  for value in "${dir}" "${node}" "${user}" "${env_file}"; do
    [[ ! ${value} =~ ${bad} ]] || die "Unsupported character (space, %, quote, backslash or \$) in: ${value}"
  done

  system_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  node_dir=$(dirname "${node}")
  case ":${system_path}:" in
    *":${node_dir}:"*) path=${system_path} ;;
    *) path="${node_dir}:${system_path}" ;;
  esac

  unit=$(<"${template}")
  unit=${unit//@USER@/${user}}
  unit=${unit//@DIR@/${dir}}
  unit=${unit//@NODE@/${node}}
  unit=${unit//@PATH@/${path}}
  unit=${unit//@ENV_FILE@/${env_file}}
fi

if [[ ${print} == yes ]]; then
  printf '%s\n' "${unit}"
  exit 0
fi

# --- Checks ------------------------------------------------------------------

[[ ${EUID} -eq 0 ]] || die "Please run as root: sudo ${invocation}"
built=yes
if [[ -n ${agent} ]]; then
  [[ -d /run/systemd/system ]] || die "systemd isn't running on this machine (a container?): run the installer without an agent id, and let CapyDesk run the gate (the agent's 浏览器 setting)."
  runuser -u "${user}" -- test -r "${dir}/package.json" || die "${user} can't read ${dir}."
  [[ -d ${dir}/node_modules/ws ]] || die "Run npm install in ${dir} first."
  [[ -f ${dir}/build/capyspark/browser-gate.mjs ]] || built=no
fi
command -v bwrap >/dev/null 2>&1 || warn "bubblewrap isn't installed (scripts/install-ubuntu-deps.sh): the gate won't start without it."

# --- browser-harness ---------------------------------------------------------

recent_python() { "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; }

# The newest Python 3.11 or later on PATH, or nothing.
find_python() {
  local candidate
  for candidate in python3.14 python3.13 python3.12 python3.11 python3; do
    if command -v "${candidate}" >/dev/null 2>&1 && recent_python "${candidate}"; then
      command -v "${candidate}"
      return 0
    fi
  done
  return 0
}

installed=""
if [[ -x ${venv}/bin/python ]]; then
  installed=$("${venv}/bin/python" -c 'import importlib.metadata as m; print(m.version("browser-harness"))' 2>/dev/null || true)
fi
if [[ ${installed} == "${version}" ]]; then
  echo "browser-harness ${version} is already in ${venv}."
else
  if [[ -n ${python} ]]; then
    py=$(command -v "${python}") || die "No such Python: ${python}"
    recent_python "${py}" || die "${python} is older than Python 3.11."
  else
    py=$(find_python)
  fi
  if [[ -z ${py} ]] && command -v uv >/dev/null 2>&1; then
    echo "No Python 3.11 or newer here: uv installs Python 3.12 into ${uv_python_dir}."
    UV_PYTHON_INSTALL_DIR="${uv_python_dir}" uv python install 3.12
    py=$(UV_PYTHON_INSTALL_DIR="${uv_python_dir}" uv python find --python-preference only-managed 3.12)
    chmod -R a+rX "${uv_python_dir}"
  fi
  [[ -n ${py} ]] || die "browser-harness needs Python 3.11 or newer (Ubuntu 22.04 has 3.10). Install uv (https://docs.astral.sh/uv/) and run this again, or name a Python with --python."
  if [[ -e ${venv} && ! -f ${venv}/pyvenv.cfg ]]; then die "${venv} exists and isn't a Python venv; move it away first."; fi
  echo "Installing browser-harness ${version} into ${venv} with $("${py}" -V 2>&1)."
  rm -rf "${venv}"
  "${py}" -m venv "${venv}" || die "Can't make a venv with ${py}: on Ubuntu install python3-venv (or python3.X-venv for that version)."
  "${venv}/bin/python" -m pip install --quiet --disable-pip-version-check --no-input "browser-harness==${version}"
fi
[[ -x ${venv}/bin/browser-harness ]] || die "${venv}/bin/browser-harness is missing after the install."
# On /opt, so the agents' sandbox sees it in every boundary mode (strict hides the home directory).
chmod -R a+rX "${venv}"
install -m 755 "${dir}/scripts/bh" /usr/local/bin/bh

if [[ -z ${agent} ]]; then
  cat <<EOF
Installed browser-harness ${version} (${venv}) and /usr/local/bin/bh.

In CapyDesk, open the settings of an agent that should use it:
  - 边界: 越界写需确认 or 严格 (browser-harness needs a boundary).
  - 浏览器: browser-harness. CapyDesk then runs the agent's browser gate, takes away
    its browser_* tools and gives it the browser-harness skill. Its state is shown there.
  - 审批: 智能体自审 is a good fit: the reviewer sees each script the agent runs with bh.
Sign the agent's browser in to sites with 登录网站 in the same settings.
EOF
  exit 0
fi

# --- The gate's service ------------------------------------------------------

unit_file=/etc/systemd/system/capydesk-browser-gate@.service
tmp_unit="${unit_file}.tmp"
printf '%s\n' "${unit}" >"${tmp_unit}"
chmod 644 "${tmp_unit}"
mv -f "${tmp_unit}" "${unit_file}"
systemctl daemon-reload
systemctl enable --quiet "${service}"

echo "Installed browser-harness ${version} (${venv}), /usr/local/bin/bh and ${unit_file}."
echo "${service} is enabled: it runs as ${user}, starts at boot and again after a crash."
[[ -e ${env_file} ]] || warn "no ${env_file}: the gate uses the defaults, so if CapyDesk runs with other settings (CAPYDESK_STATE_DIR, PORT, CAPYDESK_BROWSER, …) name its settings file with --env-file."
[[ ${built} == yes ]] || warn "no build/capyspark/browser-gate.mjs in ${dir} yet: run npm run build (or npm run build:capyspark) there before starting the gate."

cat <<EOF

This gate runs outside CapyDesk. In CapyDesk, open agent ${agent}'s settings:
  - 边界: 越界写需确认 or 严格. The gate won't serve an agent without a boundary.
  - 浏览器: keep CapyDesk 浏览器工具. With browser-harness, CapyDesk runs a gate of its own,
    which can't start while this one runs (to switch: sudo systemctl disable --now ${service}).
  - 工具: leave out the browser_* tools, or the agent has two browsers with separate sign-ins.
  - 技能: add capyspark/skills/browser-harness/SKILL.md to the 技能库 and tick it for this agent.
  - 审批: 智能体自审 is a good fit: the reviewer sees each script the agent runs with bh.

To sign the agent's browser in to sites (it opens a window on the desktop):
  npm run browser-gate -- login ${agent}       # as ${user}, in ${dir}
EOF

if [[ ${now} == no ]]; then
  echo
  echo "Next:"
  echo "  sudo systemctl start ${service}"
  echo "  journalctl -u ${service} -f"
  exit 0
fi

[[ ${built} == yes ]] || die "Not starting without a build."
systemctl restart "${service}"
sleep 2
if systemctl is-active --quiet "${service}"; then
  echo
  echo "Started ${service}. Logs: journalctl -u ${service} -f"
else
  journalctl -u "${service}" -n 20 --no-pager >&2 || true
  die "${service} didn't stay up; its log is above."
fi
