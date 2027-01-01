export const MAX_SPILL_FILES = 32;
export const MAX_SPILL_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_SPILL_ENV_BYTES = 16 * 1024;

export const SPILL_INDEX_FILE = ".spill-index";
export const SPILL_LOCK_DIR = ".spill-lock";

const SPILL_VAR_PATTERN = /^OUT_[1-9]\d*$/u;

export function isValidSpillVarName(value: string | undefined): value is string {
  return value !== undefined && SPILL_VAR_PATTERN.test(value);
}

export function buildSpillExportShell(): string {
  return `_eve_export_spills() {
  _eve_sr=$1
  _eve_idx="$_eve_sr/${SPILL_INDEX_FILE}"
  [ -d "$_eve_sr" ] && [ ! -L "$_eve_sr" ] && [ -f "$_eve_idx" ] && [ ! -L "$_eve_idx" ] || {
    unset _eve_sr _eve_idx
    return 0
  }
  while IFS=' ' read -r _eve_tag _eve_id _eve_eb _eve_ej _eve_es _eve_extra || [ -n "$_eve_tag" ]; do
    [ "$_eve_tag" = "entry" ] && [ -z "$_eve_extra" ] || continue
    case "$_eve_id" in ''|0*|*[!0-9]*) continue ;; esac
    case "$_eve_ej" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
    case "$_eve_es" in stdout|stderr) ;; *) continue ;; esac
    _eve_ep="$_eve_sr/$_eve_ej/$_eve_es"
    [ ! -L "$_eve_sr/$_eve_ej" ] && [ -f "$_eve_ep" ] && [ ! -L "$_eve_ep" ] || continue
    export "OUT_\${_eve_id}=$_eve_ep"
  done < "$_eve_idx"
  unset _eve_sr _eve_idx _eve_tag _eve_id _eve_eb _eve_ej _eve_es _eve_extra _eve_ep
}`;
}

export function buildSpillManagementShell(): string {
  return `_eve_remove_leaf() {
  _eve_sr=$1 _eve_job=$2 _eve_stream=$3
  case "$_eve_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  case "$_eve_stream" in stdout|stderr) ;; *) return 0 ;; esac
  _eve_jd="$_eve_sr/$_eve_job"
  [ -d "$_eve_jd" ] && [ ! -L "$_eve_jd" ] || return 0
  if [ -f "$_eve_jd/$_eve_stream" ] || [ -L "$_eve_jd/$_eve_stream" ]; then
    rm -f "$_eve_jd/$_eve_stream" 2>/dev/null || true
  fi
}

_eve_cleanup_job_dir_if_unused() {
  _eve_sr=$1 _eve_job=$2
  case "$_eve_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  _eve_jd="$_eve_sr/$_eve_job"
  [ -d "$_eve_jd" ] && [ ! -L "$_eve_jd" ] || return 0
  rm -f "$_eve_jd/init.sh" "$_eve_jd/pipestatus" "$_eve_jd/pid" "$_eve_jd/launcher" "$_eve_jd/exit" "$_eve_jd/exit.tmp" 2>/dev/null || true
  if [ -d "$_eve_jd/claimed" ] && [ ! -L "$_eve_jd/claimed" ]; then
    rmdir "$_eve_jd/claimed" 2>/dev/null || true
  fi
  rmdir "$_eve_jd" 2>/dev/null || true
}

_eve_acquire_spill_lock() {
  _eve_lk="$1/${SPILL_LOCK_DIR}"
  [ ! -L "$1" ] && [ ! -L "$_eve_lk" ] || return 1
  _eve_li=0
  while [ "$_eve_li" -lt 120 ]; do
    if mkdir "$_eve_lk" 2>/dev/null; then
      printf '%s\\n' "$$" > "$_eve_lk/pid" 2>/dev/null || true
      return 0
    fi
    if [ "$_eve_li" -ge 20 ] && [ -d "$_eve_lk" ] && [ ! -L "$_eve_lk" ]; then
      _eve_hp=""
      if [ -f "$_eve_lk/pid" ] && [ ! -L "$_eve_lk/pid" ]; then
        _eve_hp=$(head -c 16 "$_eve_lk/pid" 2>/dev/null)
      fi
      case "$_eve_hp" in
        ''|*[!0-9]*)
          if [ "$_eve_li" -ge 60 ]; then
            rm -f "$_eve_lk/pid" 2>/dev/null || true
            rmdir "$_eve_lk" 2>/dev/null || true
          fi
          ;;
        *)
          if ! kill -0 "$_eve_hp" 2>/dev/null; then
            rm -f "$_eve_lk/pid" 2>/dev/null || true
            rmdir "$_eve_lk" 2>/dev/null || true
          fi
          ;;
      esac
    fi
    sleep 0.025
    _eve_li=$((_eve_li + 1))
  done
  return 1
}

_eve_release_spill_lock() {
  _eve_lk="$1/${SPILL_LOCK_DIR}"
  if [ -d "$_eve_lk" ] && [ ! -L "$_eve_lk" ]; then
    rm -f "$_eve_lk/pid" 2>/dev/null || true
    rmdir "$_eve_lk" 2>/dev/null || true
  fi
}

_eve_cleanup_unregistered_job() {
  _eve_sr=$1 _eve_job=$2
  case "$_eve_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  [ -d "$_eve_sr" ] && [ ! -L "$_eve_sr" ] || return 0
  if ! _eve_acquire_spill_lock "$_eve_sr"; then
    return 0
  fi
  _eve_idx="$_eve_sr/${SPILL_INDEX_FILE}"
  _eve_in_idx=0
  if [ -f "$_eve_idx" ] && [ ! -L "$_eve_idx" ]; then
    while IFS=' ' read -r _eve_tag _eve_id _eve_eb _eve_ej _eve_es _eve_extra || [ -n "$_eve_tag" ]; do
      if [ "$_eve_tag" = "entry" ] && [ -z "$_eve_extra" ] && [ "$_eve_ej" = "$_eve_job" ]; then
        _eve_in_idx=1
        break
      fi
    done < "$_eve_idx"
  fi
  if [ "$_eve_in_idx" -eq 0 ]; then
    _eve_remove_leaf "$_eve_sr" "$_eve_job" stdout
    _eve_remove_leaf "$_eve_sr" "$_eve_job" stderr
    _eve_cleanup_job_dir_if_unused "$_eve_sr" "$_eve_job"
  fi
  _eve_release_spill_lock "$_eve_sr"
}

_eve_register_spill() {
  _eve_reg_var=""
  _eve_sr=$1 _eve_job=$2 _eve_stream=$3 _eve_bytes=$4
  case "$_eve_job" in ''|*[!A-Za-z0-9_-]*) return 1 ;; esac
  case "$_eve_stream" in stdout|stderr) ;; *) return 1 ;; esac
  case "$_eve_bytes" in ''|*[!0-9]*) return 1 ;; esac
  [ -d "$_eve_sr" ] && [ ! -L "$_eve_sr" ] || return 1
  [ -d "$_eve_sr/$_eve_job" ] && [ ! -L "$_eve_sr/$_eve_job" ] || return 1
  [ -f "$_eve_sr/$_eve_job/$_eve_stream" ] && [ ! -L "$_eve_sr/$_eve_job/$_eve_stream" ] || return 1
  _eve_acquire_spill_lock "$_eve_sr" || return 1

  _eve_idx="$_eve_sr/${SPILL_INDEX_FILE}"
  if [ -L "$_eve_idx" ]; then
    _eve_release_spill_lock "$_eve_sr"
    return 1
  fi
  _eve_filtered="$_eve_sr/.spill-in.$$"
  _eve_plan="$_eve_sr/.spill-plan.$$"
  _eve_tmp="$_eve_sr/.spill-index.tmp.$$"
  rm -f "$_eve_filtered" "$_eve_plan" "$_eve_tmp" 2>/dev/null || true
  : > "$_eve_filtered"
  if [ -f "$_eve_idx" ] && [ ! -L "$_eve_idx" ]; then
    while IFS=' ' read -r _eve_tag _eve_id _eve_eb _eve_ej _eve_es _eve_extra || [ -n "$_eve_tag" ]; do
      if [ "$_eve_tag" = "next" ] && [ -z "$_eve_eb" ]; then
        case "$_eve_id" in ''|0*|*[!0-9]*) continue ;; esac
        printf 'next %s\\n' "$_eve_id" >> "$_eve_filtered"
      elif [ "$_eve_tag" = "entry" ] && [ -z "$_eve_extra" ]; then
        case "$_eve_id" in ''|0*|*[!0-9]*) continue ;; esac
        case "$_eve_eb" in ''|*[!0-9]*) continue ;; esac
        case "$_eve_ej" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
        case "$_eve_es" in stdout|stderr) ;; *) continue ;; esac
        if [ ! -L "$_eve_sr/$_eve_ej" ] && [ -f "$_eve_sr/$_eve_ej/$_eve_es" ] && [ ! -L "$_eve_sr/$_eve_ej/$_eve_es" ]; then
          printf 'entry %s %s %s %s\\n' "$_eve_id" "$_eve_eb" "$_eve_ej" "$_eve_es" >> "$_eve_filtered"
        fi
      fi
    done < "$_eve_idx"
  fi

  _EVE_JOBS_ROOT="$_eve_sr" LC_ALL=C awk \
    -v cand_job="$_eve_job" \
    -v cand_stream="$_eve_stream" \
    -v cand_bytes="$_eve_bytes" \
    -v max_files=${MAX_SPILL_FILES} \
    -v max_bytes=${MAX_SPILL_TOTAL_BYTES} \
    -v max_env=${MAX_SPILL_ENV_BYTES} \
    '
    BEGIN {
      jobs_root = ENVIRON["_EVE_JOBS_ROOT"]
      next_id = 1
      n = 0
      total_bytes = 0
      total_env = 0
      found_id = 0
    }
    function env_len(id, job, stream) {
      return length("OUT_" id "=" jobs_root "/" job "/" stream) + 1
    }
    $1 == "next" && NF == 2 && $2 ~ /^[1-9][0-9]*$/ {
      v = $2 + 0
      if (v > next_id) next_id = v
      next
    }
    $1 == "entry" && NF == 5 && $2 ~ /^[1-9][0-9]*$/ && $3 ~ /^[0-9]+$/ && $4 ~ /^[A-Za-z0-9_-]+$/ && ($5 == "stdout" || $5 == "stderr") {
      id = $2 + 0
      bytes = $3 + 0
      job = $4
      stream = $5
      if (id >= next_id) next_id = id + 1
      key = job ":" stream
      if ((key in seen_key) || (id in seen_id)) next
      seen_key[key] = 1
      seen_id[id] = 1
      n++
      e_id[n] = id
      e_bytes[n] = bytes
      e_job[n] = job
      e_stream[n] = stream
      total_bytes += bytes
      total_env += env_len(id, job, stream)
      if (job == cand_job && stream == cand_stream) {
        found_id = id
      }
    }
    END {
      alloc_id = 0
      rejected = 0
      ev_count = 0
      if (found_id > 0) {
        alloc_id = found_id
      } else {
        cbytes = cand_bytes + 0
        cid = next_id
        cenv = env_len(cid, cand_job, cand_stream)
        if (cbytes < 0 || cbytes > max_bytes || cenv > max_env) {
          rejected = 1
        } else {
          alloc_id = cid
          next_id = cid + 1
          n++
          e_id[n] = cid
          e_bytes[n] = cbytes
          e_job[n] = cand_job
          e_stream[n] = cand_stream
          total_bytes += cbytes
          total_env += cenv
          start = 1
          while ((n - start + 1) > 1 && ((n - start + 1) > max_files || total_bytes > max_bytes || total_env > max_env)) {
            ev_count++
            ev_job[ev_count] = e_job[start]
            ev_stream[ev_count] = e_stream[start]
            total_bytes -= e_bytes[start]
            total_env -= env_len(e_id[start], e_job[start], e_stream[start])
            start++
          }
        }
      }
      kept_start = (ev_count > 0) ? (ev_count + 1) : 1
      for (i = kept_start; i <= n; i++) {
        kept_job[e_job[i]] = 1
      }
      print "RESULT " alloc_id " " rejected
      print "INDEX next " next_id
      for (i = kept_start; i <= n; i++) {
        print "INDEX entry " e_id[i] " " e_bytes[i] " " e_job[i] " " e_stream[i]
      }
      for (i = 1; i <= ev_count; i++) {
        cleanup_dir = (ev_job[i] in kept_job) ? 0 : 1
        print "EVICT " ev_job[i] " " ev_stream[i] " " cleanup_dir
      }
      if (rejected == 1) {
        cleanup_dir = (cand_job in kept_job) ? 0 : 1
        print "EVICT " cand_job " " cand_stream " " cleanup_dir
      }
    }
    ' < "$_eve_filtered" > "$_eve_plan"

  : > "$_eve_tmp"
  _eve_alloc_id=0
  _eve_rejected=1
  while IFS=' ' read -r _eve_kind _eve_a _eve_b _eve_c _eve_d _eve_e; do
    case "$_eve_kind" in
      RESULT)
        _eve_alloc_id=$_eve_a
        _eve_rejected=$_eve_b
        ;;
      INDEX)
        if [ "$_eve_a" = "next" ]; then
          printf 'next %s\\n' "$_eve_b" >> "$_eve_tmp"
        elif [ "$_eve_a" = "entry" ]; then
          printf 'entry %s %s %s %s\\n' "$_eve_b" "$_eve_c" "$_eve_d" "$_eve_e" >> "$_eve_tmp"
        fi
        ;;
      EVICT)
        _eve_remove_leaf "$_eve_sr" "$_eve_a" "$_eve_b"
        if [ "$_eve_c" = "1" ]; then
          _eve_cleanup_job_dir_if_unused "$_eve_sr" "$_eve_a"
        fi
        ;;
    esac
  done < "$_eve_plan"

  if [ ! -L "$_eve_idx" ] && mv -f "$_eve_tmp" "$_eve_idx" 2>/dev/null; then
    _eve_saved=1
  else
    rm -f "$_eve_tmp" 2>/dev/null || true
    _eve_saved=0
  fi
  rm -f "$_eve_filtered" "$_eve_plan" 2>/dev/null || true
  _eve_release_spill_lock "$_eve_sr"

  if [ "$_eve_saved" = "1" ] && [ "$_eve_rejected" = "0" ] && [ "$_eve_alloc_id" -gt 0 ] 2>/dev/null; then
    chmod 0444 "$_eve_sr/$_eve_job/$_eve_stream" 2>/dev/null || true
    _eve_reg_var="OUT_\${_eve_alloc_id}"
    return 0
  fi
  return 1
}`;
}
