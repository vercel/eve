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
  _eve_es_sr=$1
  _eve_es_idx="$_eve_es_sr/${SPILL_INDEX_FILE}"
  [ -d "$_eve_es_sr" ] && [ ! -L "$_eve_es_sr" ] && [ -f "$_eve_es_idx" ] && [ ! -L "$_eve_es_idx" ] || {
    unset _eve_es_sr _eve_es_idx
    return 0
  }
  while IFS=' ' read -r _eve_es_tag _eve_es_id _eve_es_eb _eve_es_ej _eve_es_es _eve_es_extra || [ -n "$_eve_es_tag" ]; do
    [ "$_eve_es_tag" = "entry" ] && [ -z "$_eve_es_extra" ] || continue
    case "$_eve_es_id" in ''|0*|*[!0-9]*) continue ;; esac
    case "$_eve_es_ej" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
    case "$_eve_es_es" in stdout|stderr) ;; *) continue ;; esac
    _eve_es_ep="$_eve_es_sr/$_eve_es_ej/$_eve_es_es"
    [ ! -L "$_eve_es_sr/$_eve_es_ej" ] && [ -f "$_eve_es_ep" ] && [ ! -L "$_eve_es_ep" ] || continue
    export "OUT_\${_eve_es_id}=$_eve_es_ep"
  done < "$_eve_es_idx"
  unset _eve_es_sr _eve_es_idx _eve_es_tag _eve_es_id _eve_es_eb _eve_es_ej _eve_es_es _eve_es_extra _eve_es_ep
}`;
}

export function buildSpillManagementShell(): string {
  return `_eve_remove_leaf() {
  _eve_rl_sr=$1 _eve_rl_job=$2 _eve_rl_stream=$3
  case "$_eve_rl_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  case "$_eve_rl_stream" in stdout|stderr) ;; *) return 0 ;; esac
  _eve_rl_jd="$_eve_rl_sr/$_eve_rl_job"
  [ -d "$_eve_rl_jd" ] && [ ! -L "$_eve_rl_jd" ] || return 0
  if [ -f "$_eve_rl_jd/$_eve_rl_stream" ] || [ -L "$_eve_rl_jd/$_eve_rl_stream" ]; then
    rm -f "$_eve_rl_jd/$_eve_rl_stream" 2>/dev/null || true
  fi
}

_eve_cleanup_job_dir_if_unused() {
  _eve_cj_sr=$1 _eve_cj_job=$2
  case "$_eve_cj_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  _eve_cj_jd="$_eve_cj_sr/$_eve_cj_job"
  [ -d "$_eve_cj_jd" ] && [ ! -L "$_eve_cj_jd" ] || return 0
  rm -f "$_eve_cj_jd/init.sh" "$_eve_cj_jd/pipestatus" "$_eve_cj_jd/pid" "$_eve_cj_jd/launcher" "$_eve_cj_jd/exit" "$_eve_cj_jd/exit.tmp" 2>/dev/null || true
  if [ -d "$_eve_cj_jd/claimed" ] && [ ! -L "$_eve_cj_jd/claimed" ]; then
    rmdir "$_eve_cj_jd/claimed" 2>/dev/null || true
  fi
  rmdir "$_eve_cj_jd" 2>/dev/null || true
}

_eve_acquire_spill_lock() {
  _eve_lk_dir="$1/${SPILL_LOCK_DIR}"
  [ ! -L "$1" ] && [ ! -L "$_eve_lk_dir" ] || return 1
  _eve_lk_i=0
  while [ "$_eve_lk_i" -lt 120 ]; do
    if mkdir "$_eve_lk_dir" 2>/dev/null; then
      printf '%s\\n' "$$" > "$_eve_lk_dir/pid" 2>/dev/null || true
      return 0
    fi
    if [ "$_eve_lk_i" -ge 20 ] && [ -d "$_eve_lk_dir" ] && [ ! -L "$_eve_lk_dir" ]; then
      _eve_lk_hp=""
      if [ -f "$_eve_lk_dir/pid" ] && [ ! -L "$_eve_lk_dir/pid" ]; then
        _eve_lk_hp=$(head -c 16 "$_eve_lk_dir/pid" 2>/dev/null)
      fi
      case "$_eve_lk_hp" in
        ''|*[!0-9]*)
          if [ "$_eve_lk_i" -ge 60 ]; then
            rm -f "$_eve_lk_dir/pid" 2>/dev/null || true
            rmdir "$_eve_lk_dir" 2>/dev/null || true
          fi
          ;;
        *)
          if ! kill -0 "$_eve_lk_hp" 2>/dev/null; then
            rm -f "$_eve_lk_dir/pid" 2>/dev/null || true
            rmdir "$_eve_lk_dir" 2>/dev/null || true
          fi
          ;;
      esac
    fi
    sleep 0.025
    _eve_lk_i=$((_eve_lk_i + 1))
  done
  return 1
}

_eve_release_spill_lock() {
  _eve_lk_dir="$1/${SPILL_LOCK_DIR}"
  if [ -d "$_eve_lk_dir" ] && [ ! -L "$_eve_lk_dir" ]; then
    rm -f "$_eve_lk_dir/pid" 2>/dev/null || true
    rmdir "$_eve_lk_dir" 2>/dev/null || true
  fi
}

_eve_cleanup_unregistered_job() {
  _eve_cu_sr=$1 _eve_cu_job=$2
  case "$_eve_cu_job" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  [ -d "$_eve_cu_sr" ] && [ ! -L "$_eve_cu_sr" ] || return 0
  if ! _eve_acquire_spill_lock "$_eve_cu_sr"; then
    return 0
  fi
  _eve_cu_idx="$_eve_cu_sr/${SPILL_INDEX_FILE}"
  _eve_cu_in=0
  if [ -f "$_eve_cu_idx" ] && [ ! -L "$_eve_cu_idx" ]; then
    while IFS=' ' read -r _eve_cu_tag _eve_cu_id _eve_cu_eb _eve_cu_ej _eve_cu_es _eve_cu_extra || [ -n "$_eve_cu_tag" ]; do
      if [ "$_eve_cu_tag" = "entry" ] && [ -z "$_eve_cu_extra" ] && [ "$_eve_cu_ej" = "$_eve_cu_job" ]; then
        _eve_cu_in=1
        break
      fi
    done < "$_eve_cu_idx"
  fi
  if [ "$_eve_cu_in" -eq 0 ]; then
    _eve_remove_leaf "$_eve_cu_sr" "$_eve_cu_job" stdout
    _eve_remove_leaf "$_eve_cu_sr" "$_eve_cu_job" stderr
    _eve_cleanup_job_dir_if_unused "$_eve_cu_sr" "$_eve_cu_job"
  fi
  _eve_release_spill_lock "$_eve_cu_sr"
}

_eve_register_spill() {
  _eve_reg_var=""
  _eve_rs_sr=$1 _eve_rs_job=$2 _eve_rs_stream=$3 _eve_rs_bytes=$4
  case "$_eve_rs_job" in ''|*[!A-Za-z0-9_-]*) return 1 ;; esac
  case "$_eve_rs_stream" in stdout|stderr) ;; *) return 1 ;; esac
  case "$_eve_rs_bytes" in ''|*[!0-9]*) return 1 ;; esac
  [ -d "$_eve_rs_sr" ] && [ ! -L "$_eve_rs_sr" ] || return 1
  [ -d "$_eve_rs_sr/$_eve_rs_job" ] && [ ! -L "$_eve_rs_sr/$_eve_rs_job" ] || return 1
  [ -f "$_eve_rs_sr/$_eve_rs_job/$_eve_rs_stream" ] && [ ! -L "$_eve_rs_sr/$_eve_rs_job/$_eve_rs_stream" ] || return 1
  _eve_acquire_spill_lock "$_eve_rs_sr" || return 1

  _eve_rs_idx="$_eve_rs_sr/${SPILL_INDEX_FILE}"
  if [ -L "$_eve_rs_idx" ]; then
    _eve_release_spill_lock "$_eve_rs_sr"
    return 1
  fi
  _eve_rs_filtered="$_eve_rs_sr/.spill-in.$$"
  _eve_rs_plan="$_eve_rs_sr/.spill-plan.$$"
  _eve_rs_tmp="$_eve_rs_sr/.spill-index.tmp.$$"
  rm -f "$_eve_rs_filtered" "$_eve_rs_plan" "$_eve_rs_tmp" 2>/dev/null || true
  : > "$_eve_rs_filtered"
  if [ -f "$_eve_rs_idx" ] && [ ! -L "$_eve_rs_idx" ]; then
    while IFS=' ' read -r _eve_rs_tag _eve_rs_id _eve_rs_eb _eve_rs_ej _eve_rs_es _eve_rs_extra || [ -n "$_eve_rs_tag" ]; do
      if [ "$_eve_rs_tag" = "next" ] && [ -z "$_eve_rs_eb" ]; then
        case "$_eve_rs_id" in ''|0*|*[!0-9]*) continue ;; esac
        printf 'next %s\\n' "$_eve_rs_id" >> "$_eve_rs_filtered"
      elif [ "$_eve_rs_tag" = "entry" ] && [ -z "$_eve_rs_extra" ]; then
        case "$_eve_rs_id" in ''|0*|*[!0-9]*) continue ;; esac
        case "$_eve_rs_eb" in ''|*[!0-9]*) continue ;; esac
        case "$_eve_rs_ej" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
        case "$_eve_rs_es" in stdout|stderr) ;; *) continue ;; esac
        if [ ! -L "$_eve_rs_sr/$_eve_rs_ej" ] && [ -f "$_eve_rs_sr/$_eve_rs_ej/$_eve_rs_es" ] && [ ! -L "$_eve_rs_sr/$_eve_rs_ej/$_eve_rs_es" ]; then
          printf 'entry %s %s %s %s\\n' "$_eve_rs_id" "$_eve_rs_eb" "$_eve_rs_ej" "$_eve_rs_es" >> "$_eve_rs_filtered"
        fi
      fi
    done < "$_eve_rs_idx"
  fi

  _EVE_JOBS_ROOT="$_eve_rs_sr" LC_ALL=C awk \
    -v cand_job="$_eve_rs_job" \
    -v cand_stream="$_eve_rs_stream" \
    -v cand_bytes="$_eve_rs_bytes" \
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
    ' < "$_eve_rs_filtered" > "$_eve_rs_plan"

  : > "$_eve_rs_tmp"
  _eve_rs_alloc=0
  _eve_rs_rej=1
  while IFS=' ' read -r _eve_rs_kind _eve_rs_a _eve_rs_b _eve_rs_c _eve_rs_d _eve_rs_e; do
    case "$_eve_rs_kind" in
      RESULT)
        _eve_rs_alloc=$_eve_rs_a
        _eve_rs_rej=$_eve_rs_b
        ;;
      INDEX)
        if [ "$_eve_rs_a" = "next" ]; then
          printf 'next %s\\n' "$_eve_rs_b" >> "$_eve_rs_tmp"
        elif [ "$_eve_rs_a" = "entry" ]; then
          printf 'entry %s %s %s %s\\n' "$_eve_rs_b" "$_eve_rs_c" "$_eve_rs_d" "$_eve_rs_e" >> "$_eve_rs_tmp"
        fi
        ;;
      EVICT)
        _eve_remove_leaf "$_eve_rs_sr" "$_eve_rs_a" "$_eve_rs_b"
        if [ "$_eve_rs_c" = "1" ]; then
          _eve_cleanup_job_dir_if_unused "$_eve_rs_sr" "$_eve_rs_a"
        fi
        ;;
    esac
  done < "$_eve_rs_plan"

  if [ ! -L "$_eve_rs_idx" ] && mv -f "$_eve_rs_tmp" "$_eve_rs_idx" 2>/dev/null; then
    _eve_rs_saved=1
  else
    rm -f "$_eve_rs_tmp" 2>/dev/null || true
    _eve_rs_saved=0
  fi
  rm -f "$_eve_rs_filtered" "$_eve_rs_plan" 2>/dev/null || true
  _eve_release_spill_lock "$_eve_rs_sr"

  if [ "$_eve_rs_saved" = "1" ] && [ "$_eve_rs_rej" = "0" ] && [ "$_eve_rs_alloc" -gt 0 ] 2>/dev/null; then
    chmod 0444 "$_eve_rs_sr/$_eve_rs_job/$_eve_rs_stream" 2>/dev/null || true
    _eve_reg_var="OUT_\${_eve_rs_alloc}"
    return 0
  fi
  return 1
}`;
}
