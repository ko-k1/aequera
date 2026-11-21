# Shared NixOS setup for the wrappers in this directory (aequera-run.sh,
# test-shell.sh); source it, then call nixos_fhs_exec <script> [args...] to
# run a repo script under steam-run.
#
# Mozilla's prebuilt artifact binaries (firefox, xpcshell) expect an FHS
# system: on NixOS they cannot find GTK/X11, and `mach bootstrap` refuses the
# distro. steam-run provides the FHS environment, with:
#   - LD_LIBRARY_PATH unset: a nix-shell's libraries can need a newer glibc
#     than the FHS one and break loading;
#   - TMPDIR under .tmp/: steam-run cannot see /tmp/nix-shell.* dirs;
#   - XDG_CACHE_HOME under .tmp/: the host ~/.cache/fontconfig crashes the
#     browser at startup (SIGSEGV in FcNameUnparseLangSet);
#   - MINIDUMP_SAVE_PATH under .tmp/: crash dumps survive temp profiles;
#   - the host's GTK_IM_MODULE restored after steam-run's /etc/profile sets
#     it to xim: on Wayland GTK cannot create an XIM context, so Firefox sees
#     XMODIFIERS=@im=fcitx but no working client context and never composes
#     (fcitx5/mozc Japanese input). steam-run's xim default is for X11 only.
# Expects ROOT (repo root) to be set by the caller. Runs in
# worktree/${AEQUERA_WORKTREE:-firefox} (candidate: the rebased candidate).

nixos_fhs_exec() {
  if ! command -v steam-run >/dev/null 2>&1; then
    echo "nixos: steam-run not found; enable programs.steam or add pkgs.steam-run" >&2
    exit 2
  fi
  local state="$ROOT/.tmp/nixos"
  mkdir -p "$state/tmp" "$state/cache" "$state/dumps"
  local wt="${AEQUERA_WORKTREE:-firefox}"
  case "$wt" in
    ""|.|..|*[!A-Za-z0-9._-]*)
      echo "nixos: AEQUERA_WORKTREE must name a directory under worktree/ (got '$wt')" >&2
      exit 2 ;;
  esac
  cd "$ROOT/worktree/$wt"
  # steam-run's /etc/profile exports GTK_IM_MODULE=xim (an X11-era IME path);
  # on Wayland GTK then fails to create the context, while XMODIFIERS still
  # tells Firefox to wait for fcitx. Carry the host's choice through and set
  # it after that profile has run.
  local host_gtk_im_module="${GTK_IM_MODULE-}"
  exec env -u LD_LIBRARY_PATH \
    TMPDIR="$state/tmp" \
    XDG_CACHE_HOME="$state/cache" \
    MINIDUMP_SAVE_PATH="$state/dumps" \
    AEQUERA_HOST_GTK_IM_MODULE="$host_gtk_im_module" \
    steam-run bash -c '
      if [ -n "${AEQUERA_HOST_GTK_IM_MODULE:-}" ]; then
        export GTK_IM_MODULE="$AEQUERA_HOST_GTK_IM_MODULE"
      else
        unset GTK_IM_MODULE
      fi
      unset AEQUERA_HOST_GTK_IM_MODULE
      exec bash "$@"
    ' aequera-fhs "$@"
}
