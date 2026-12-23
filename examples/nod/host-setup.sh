#!/bin/bash
set -euo pipefail

node_version=24.22.2
node_sha256=361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9
pnpm_version=12.30.1
docker_certificate_sha256=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570

stop() {
	echo "Nod host setup stopped: $1" >&2
	exit 1
}

require_supported_host() {
	[ "$(id -u)" = 0 ] || stop "Run this script as root."
	local release
	release="$(sed -n 's/^\(ID\|VERSION_ID\)=//p' /etc/os-release | tr -d '"' | sort | paste -sd:)"
	[ "$release $(dpkg --print-architecture)" = "24.04:ubuntu amd64" ] ||
		stop "Use an Ubuntu 24.04 amd64 host."
}

require_compatible_tools() {
	if command -v docker >/dev/null; then
		local engine
		engine="$(docker version --format '{{.Client.Version}}' 2>/dev/null || true)"
		[ "${engine%%.*}" -ge 28 ] 2>/dev/null ||
			stop "Upgrade the installed Docker Engine to 28 or newer. This script does not replace it."
		docker compose version >/dev/null 2>&1 ||
			stop "Install the Docker Compose plugin for the existing Docker Engine."
		docker buildx version >/dev/null 2>&1 ||
			stop "Install the Docker Buildx plugin for the existing Docker Engine."
	elif [[ "$(dpkg --status containerd runc 2>/dev/null)" == *"Status: install ok installed"* ]]; then
		stop "Use a host without the Ubuntu containerd or runc packages. Docker Engine would replace them."
	fi
	if command -v node >/dev/null; then
		case "$(node --version)" in
			v24.*) ;;
			*) stop "Use a host without another Node version, or change the installed one to Node 24." ;;
		esac
	fi
}

update_packages() {
	local attempt
	for attempt in {1..30}; do
		apt-get update -q && return
		echo "Waiting for the system package manager, attempt ${attempt} of 30."
		sleep 10
	done
	stop "Could not update the package lists. Check the package sources and run this script again."
}

install_packages() {
	apt-get -o DPkg::Lock::Timeout=300 install -q -y --no-install-recommends "$@" ||
		stop "Could not install $*. Check the messages above and run this script again."
}

fetch_verified() {
	curl --fail --silent --show-error --location --proto '=https' --retry 3 --output "$3" "$1"
	echo "$2  $3" | sha256sum --check --quiet || stop "The download from $1 changed. Review the new release before you continue."
}

install_docker() {
	command -v docker >/dev/null && return
	install -d -m 0755 /etc/apt/keyrings
	fetch_verified https://download.docker.com/linux/ubuntu/gpg "$docker_certificate_sha256" "$downloads/docker.asc"
	install -m 0644 "$downloads/docker.asc" /etc/apt/keyrings/docker.asc
	echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
		>/etc/apt/sources.list.d/docker.list
	update_packages
	install_packages docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

install_node() {
	if ! command -v node >/dev/null; then
		local release="node-v${node_version}-linux-x64"
		fetch_verified "https://nodejs.org/dist/v${node_version}/${release}.tar.gz" "$node_sha256" "$downloads/node.tar.gz"
		tar --extract --gzip --file "$downloads/node.tar.gz" --directory /opt --no-same-owner
		ln -s "/opt/${release}/bin/node" "/opt/${release}/bin/npm" /usr/local/bin/
	fi
	if ! command -v pnpm >/dev/null; then
		npm install --global --prefix /usr/local --no-fund --no-audit "pnpm@${pnpm_version}"
	fi
}

export DEBIAN_FRONTEND=noninteractive
require_supported_host
require_compatible_tools
downloads="$(mktemp -d)"
trap 'rm -rf "$downloads"' EXIT
update_packages
install_packages ca-certificates curl git tar
install_docker
install_node
if [ -d /run/systemd/system ]; then systemctl enable --now docker; fi
echo "Nod host setup finished. $(docker --version). Node $(node --version). pnpm $(pnpm --version)."
