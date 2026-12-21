#!/system/bin/sh
# Pixel: existing Magisk service entry. Never run a Termux executable as root.
set -eu
umask 077

# Emit fixed status codes, never daemon output, credentials or device identifiers.
note() {
    if [ "$mode" = --check ]; then echo "$1"; else /system/bin/log -t AutoJS6Boot "$1" || :; fi
}

# A fixed user and fixed payload. Re-check the UID after any Termux reinstall.
as_termux() {
    su -g 10256 -G 3003 -G 9997 -G 1078 -G 3009 u0_a256 -c "
        set -eu
        umask 077
        test \"\$(/system/bin/id -u)\" = 10256
        unset LD_PRELOAD
        export ANDROID_DATA=/data ANDROID_ROOT=/system HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr TMPDIR=/data/data/com.termux/files/usr/tmp PATH=/data/data/com.termux/files/usr/bin:/data/data/com.termux/files/usr/bin/applets:/system/bin TERM=xterm-256color
        cd \"\$HOME\"
        $1
    " </dev/null >/dev/null 2>&1
}

# Wait outside the Magisk boot path. BOOT_COMPLETED alone is not sufficient for CE data.
ready() {
    [ "$(getprop sys.boot_completed)" = 1 ] &&
        [ "$(getprop sys.user.0.ce_available)" = true ]
}

launch() {
    if ! ready; then
        if [ "$mode" = --check ]; then note WAITING_FOR_UNLOCK; return 1; fi
        note WAITING_FOR_UNLOCK
        until ready; do sleep 10; done
    fi
    if [ "$(stat -c %u /data/data/com.termux/files/home 2>/dev/null)" != 10256 ]; then
        note TERMUX_OWNER_MISMATCH
        return 1
    fi
    STATE_DIR=/data/data/com.termux/files/home/.local/share/one-autojs6
    if [ "$mode" = boot ] && [ -d "$STATE_DIR" ] && [ ! -L "$STATE_DIR" ]; then
        chown -hR 10256:10256 "$STATE_DIR" 2>/dev/null || note STATE_OWNER_REPAIR_WARN
    fi
    if ! as_termux 'test -x "$PREFIX/bin/sshd"
        test -x "$PREFIX/bin/setsid"
        test -x "$PREFIX/bin/node"
        test -x "$PREFIX/bin/bash"
        test -x "$PREFIX/bin/flock"'; then
        note TERMUX_ENV_UNAVAILABLE
        return 1
    fi
    if [ "$mode" = boot ]; then
        as_termux '"$PREFIX/bin/sshd"' || note SSHD_ALREADY_BOUND_OR_FAILED
    fi
    if ! as_termux 'cd .local/share/one-autojs6
        test -r bootstrap/node_daemon.sh
        test -r bootstrap/supervisor.mjs
        test -r active.json
        test -w run
        bash -n bootstrap/node_daemon.sh'; then
        note SUPERVISOR_UNREADABLE
        return 1
    fi
    if [ "$mode" = --check ]; then note BOOT_CHECK_OK; return 0; fi
    # MQTT already retries offline; a failed public ping must never block startup.
    if as_termux 'cd .local/share/one-autojs6
        setsid -f flock -n -F run/boot.lock bash bootstrap/node_daemon.sh'; then
        note SUPERVISOR_LAUNCH_REQUESTED
    else
        note SUPERVISOR_LAUNCH_FAILED
        return 1
    fi
}

mode=boot
case "$#" in
    0) launch </dev/null >/dev/null 2>&1 & ;;
    1) [ "$1" = --check ] || exit 2
       mode=--check
       launch ;;
    *) exit 2 ;;
esac
