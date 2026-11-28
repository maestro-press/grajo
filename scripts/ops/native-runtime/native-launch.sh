#!/bin/sh
# Crow native model runtime launcher: the ExecStart of crow-native@<port>.service.
#
# Installed ROOT-OWNED (0755, e.g. /usr/local/lib/crow/native-launch.sh) and
# named by the rendered unit; see render-unit.mjs.
#
# The unit has NO EnvironmentFile: one could set LD_PRELOAD/LD_AUDIT (they run
# inside this very shell before any check) or llama.cpp's LLAMA_ARG_* /
# LLAMA_API_KEY (they set flags the command line never names). The gateway's
# request arrives as DATA instead: the credential $CREDENTIALS_DIRECTORY/args
# (LoadCredential=args:<CROW_HOME>/native-units/%i.args). That file is written
# by the gateway's uid, so EVERYTHING in it is untrusted. This script reads it
# line by line, accepts exactly these keys (each at most once) and refuses
# (exit 2, one stderr line, nothing run) anything else:
#   CROW_NATIVE_RELEASE  runtime release dir name   [A-Za-z0-9._-]+, no ".."
#   CROW_NATIVE_BIN_SHAPE  top (<release>/llama-server), build
#                        (<release>/build/bin/llama-server) or nested
#                        (<release>/llama-<release>/llama-server, the pinned
#                        tarballs' layout): the shape the gateway resolved;
#                        used exactly, never guessed
#   CROW_NATIVE_MODEL    model file in the blob dir  same rule
#   CROW_NATIVE_MMPROJ   optional mmproj file        same rule
#   CROW_NATIVE_PORT     must equal $1 (%i, the native pool 18100-18199)
#   CROW_NATIVE_ARGS     space-separated --flag[=value] items; flag on the
#                        allow-list below, value [A-Za-z0-9._:-]+, and a value
#                        may start with "-" only as a number of a numeric flag
# llama-server is exec'd under `env -i`, so no inherited variable survives.
# It never evals, never sources, and never expands untrusted text unquoted. The
# allow-list is kept equal to servers/gateway/models/native-unit.js by
# tests/native-launch-wrapper.test.js.
set -eu
LC_ALL=C
NATIVE_ROOT=/run/crow-native

refuse() {
  printf 'crow-native-launch: refused: %s\n' "$1" >&2
  exit 2
}

name_ok() {
  case $1 in
    ''|.|*..*|*[!A-Za-z0-9._-]*) return 1 ;;
  esac
  return 0
}

value_ok() {
  case $1 in
    ''|*[!A-Za-z0-9._:-]*) return 1 ;;
  esac
  return 0
}

number_ok() {
  case $1 in
    ''|.*|*.|*.*.*|*[!0-9.]*) return 1 ;;
  esac
  return 0
}

[ "$#" -eq 1 ] || refuse "expected exactly one argument (the unit instance, a port)"
PORT=$1
case $PORT in
  181[0-9][0-9]) ;;
  *) refuse "the unit instance is not a port of the native pool" ;;
esac

CRED_DIR=${CREDENTIALS_DIRECTORY-}
[ -n "$CRED_DIR" ] || refuse "no credentials directory (the unit's LoadCredential)"
ARGS_FILE=$CRED_DIR/args
[ -f "$ARGS_FILE" ] || refuse "no args credential"

REL=; SHAPE=; MODEL=; MMPROJ=; APORT=; ARGS=
seen_rel=0; seen_shape=0; seen_model=0; seen_mmproj=0; seen_port=0; seen_args=0
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    '') ;;
    CROW_NATIVE_RELEASE=*) [ "$seen_rel" = 0 ] || refuse "a key appears twice"; seen_rel=1; REL=${line#*=} ;;
    CROW_NATIVE_BIN_SHAPE=*) [ "$seen_shape" = 0 ] || refuse "a key appears twice"; seen_shape=1; SHAPE=${line#*=} ;;
    CROW_NATIVE_MODEL=*) [ "$seen_model" = 0 ] || refuse "a key appears twice"; seen_model=1; MODEL=${line#*=} ;;
    CROW_NATIVE_MMPROJ=*) [ "$seen_mmproj" = 0 ] || refuse "a key appears twice"; seen_mmproj=1; MMPROJ=${line#*=} ;;
    CROW_NATIVE_PORT=*) [ "$seen_port" = 0 ] || refuse "a key appears twice"; seen_port=1; APORT=${line#*=} ;;
    CROW_NATIVE_ARGS=*) [ "$seen_args" = 0 ] || refuse "a key appears twice"; seen_args=1; ARGS=${line#*=} ;;
    *) refuse "the args credential has a line that is not one of the six keys" ;;
  esac
done < "$ARGS_FILE"

[ "$APORT" = "$PORT" ] || refuse "CROW_NATIVE_PORT does not match the unit instance"
name_ok "$REL" || refuse "CROW_NATIVE_RELEASE is not a plain name"
name_ok "$MODEL" || refuse "CROW_NATIVE_MODEL is not a plain file name"
if [ -n "$MMPROJ" ]; then
  name_ok "$MMPROJ" || refuse "CROW_NATIVE_MMPROJ is not a plain file name"
fi

# The three fixed shapes a llama.cpp release extracts its server binary to; the
# gateway names the one it resolved, so what runs is what it planned. `nested`
# uses the SAME validated release name, never a free-form directory.
case $SHAPE in
  top) BIN=$NATIVE_ROOT/runtimes/$REL/llama-server ;;
  build) BIN=$NATIVE_ROOT/runtimes/$REL/build/bin/llama-server ;;
  nested) BIN=$NATIVE_ROOT/runtimes/$REL/llama-$REL/llama-server ;;
  *) refuse "CROW_NATIVE_BIN_SHAPE is not top, build or nested" ;;
esac

set -- --host 127.0.0.1 --port "$PORT" --model "$NATIVE_ROOT/blobs/$MODEL"
if [ -n "$MMPROJ" ]; then
  set -- "$@" --mmproj "$NATIVE_ROOT/blobs/$MMPROJ"
fi

rest=$ARGS
while :; do
  while :; do
    case $rest in
      ' '*) rest=${rest# } ;;
      *) break ;;
    esac
  done
  [ -n "$rest" ] || break
  item=${rest%% *}
  rest=${rest#"$item"}
  case $item in
    --*=*) flag=${item%%=*}; value=${item#*=}; has_value=1 ;;
    --*) flag=$item; value=; has_value=0 ;;
    *) refuse "an argument is not a --flag" ;;
  esac
  case $flag in
    --ctx-size|--n-gpu-layers|--parallel|--spec-draft-n-max|--temp|--top-p|--top-k|--min-p|--presence-penalty|--reasoning-budget|--batch-size|--ubatch-size|--threads|--threads-batch) # value-flags-num
      [ "$has_value" = 1 ] || refuse "a flag that needs a value has none"
      value_ok "$value" || refuse "a flag value is not [A-Za-z0-9._:-]+"
      case $value in
        -*) number_ok "${value#-}" || refuse "a value starting with - is not a number" ;;
      esac
      set -- "$@" "$flag" "$value"
      ;;
    --alias|--flash-attn|--cache-type-k|--cache-type-v|--spec-type|--pooling) # value-flags-text
      [ "$has_value" = 1 ] || refuse "a flag that needs a value has none"
      value_ok "$value" || refuse "a flag value is not [A-Za-z0-9._:-]+"
      case $value in
        -*) refuse "a text value may not start with -" ;;
      esac
      set -- "$@" "$flag" "$value"
      ;;
    --jinja|--no-mmap|--no-op-offload|--embedding|--reranking) # bool-flags
      [ "$has_value" = 0 ] || refuse "a flag that takes no value was given one"
      set -- "$@" "$flag"
      ;;
    *) refuse "a flag is not on the allow-list" ;;
  esac
done

exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent MESA_SHADER_CACHE_DIR=/var/cache/crow-native/"$PORT" "$BIN" "$@"
