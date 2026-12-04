#!/usr/bin/env bash
# usage: run-isolated-from-live-gateways.sh <workdir> <cmd...>
# Private user+mount+pid namespaces. Hides the host service manager from the
# live-gateway fence: /run/systemd (=> "System has not been booted with systemd"),
# the user bus/runtime dir, and user unit definitions. Host gateways are never
# contacted. OpenClaw's temp root /tmp/openclaw (hard-coded in
# src/infra/tmp-openclaw-dir.ts; no product code reads OPENCLAW_TMP_DIR) is the
# live gateway's on a prince seat, so it gets a private tmpfs too: tests and
# builds neither write there nor take its service-lifecycle locks. The rest of
# /tmp and $HOME stay shared, so a command can still write files outside.
set -euo pipefail
wd=$1; shift
uid=$(id -u); gid=$(id -g)
exec unshare --user --map-root-user --mount --pid --fork --mount-proc --propagation private \
  bash -c '
    set -e
    uid=$1; gid=$2; wd=$3; shift 3
    mount -t tmpfs tmpfs /run/systemd
    mount -t tmpfs tmpfs /run/user/$uid
    [ -d /run/dbus ] && mount -t tmpfs tmpfs /run/dbus
    [ -d "$HOME/.config/systemd" ] && mount -t tmpfs tmpfs "$HOME/.config/systemd"
    # Mounted only where it exists: creating it here would create it on the host.
    [ -d /tmp/openclaw ] && mount -t tmpfs -o mode=0700 tmpfs /tmp/openclaw
    cd "$wd"
    # bash stays PID 1 (no exec) so orphaned descendants are reaped and process groups drain.
    unshare --user --map-user=$uid --map-group=$gid -- env -u DBUS_SESSION_BUS_ADDRESS "$@"
    exit $?
  ' iso "$uid" "$gid" "$wd" "$@"
