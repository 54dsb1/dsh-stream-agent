#include "sb.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

/* ------------------------------------------------------------------------
 * Windows platform layer: path translation, PATH/PATHEXT resolution, process
 * creation with an explicit handle list (no handle leaks into grandchildren),
 * a Job Object for whole-tree kills, and the optional Git Bash fallback.
 * ------------------------------------------------------------------------ */

char *sb_getenv(const char *name) {
  wchar_t *wname = sb_wide(name);
  if (wname == NULL) return NULL;
  DWORD n = GetEnvironmentVariableW(wname, NULL, 0);
  if (n == 0) return NULL;
  wchar_t *buf = (wchar_t *)sb_alloc((size_t)n * sizeof(wchar_t));
  DWORD got = GetEnvironmentVariableW(wname, buf, n);
  if (got == 0 || got >= n) return NULL;
  return sb_utf8(buf);
}

static void to_slashes(char *s) {
  for (; *s != 0; s++) if (*s == '\\') *s = '/';
}

char *sb_getcwd(void) {
  DWORD n = GetCurrentDirectoryW(0, NULL);
  if (n == 0) return sb_strdup(".");
  wchar_t *buf = (wchar_t *)sb_alloc((size_t)n * sizeof(wchar_t));
  DWORD got = GetCurrentDirectoryW(n, buf);
  if (got == 0 || got >= n) return sb_strdup(".");
  char *s = sb_utf8(buf);
  if (s == NULL) return sb_strdup(".");
  to_slashes(s);
  return s;
}

int sb_expand_path(const char *posix, wchar_t *out, size_t cap) {
  if (!posix || !*posix) return 0;
  if (strcmp(posix, "/dev/null") == 0) {
    wcscpy(out, L"NUL");
    return 1;
  }
  char *tmp = NULL;
  if (!strcmp(posix,"/tmp") || strncmp(posix, "/tmp/", 5) == 0) {
    const char *t = sb_getenv("TEMP");
    if (t == NULL) t = sb_getenv("TMP");
    if (t != NULL) {
      size_t n = strlen(t) + strlen(posix + 4) + 1;
      tmp = (char *)sb_alloc(n);
      snprintf(tmp, n, "%s%s", t, posix + 4);
      posix = tmp;
    }
  }
  if (posix[0] == '/' && posix[1] != 0 && posix[2] == '/' &&
      ((posix[1] >= 'a' && posix[1] <= 'z') || (posix[1] >= 'A' && posix[1] <= 'Z'))) {
    size_t n = strlen(posix) + 8;
    tmp = (char *)sb_alloc(n);
    snprintf(tmp, n, "%c:%s", (char)(posix[1] >= 'a' ? posix[1] - 32 : posix[1]), posix + 2);
    posix = tmp;
  } else if (strncmp(posix, "//", 2) == 0) {
    tmp = sb_strdup(posix); /* UNC */
    posix = tmp;
  } else if (posix[0] == '/') {
    char *cwd = sb_getcwd();
    char drive = cwd[0];
    size_t n = strlen(posix) + 4;
    tmp = (char *)sb_alloc(n);
    snprintf(tmp, n, "%c:%s", drive, posix);
    posix = tmp;
  } else if (!(posix[0] != 0 && posix[1] == ':')) {
    /* relative path (with or without separators) */
    char *cwd = sb_getcwd();
    size_t n = strlen(cwd) + strlen(posix) + 2;
    tmp = (char *)sb_alloc(n);
    snprintf(tmp, n, "%s/%s", cwd, posix);
    posix = tmp;
  }

  wchar_t *w = sb_wide(posix);
  if (w == NULL) return 0;
  if (wcslen(w) + 1 > cap) return 0;
  wcscpy(out, w);
  for (wchar_t *p = out; *p != 0; p++) if (*p == L'/') *p = L'\\';
  return 1;
}

int sb_file_exists(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 0;
  DWORD a = GetFileAttributesW(wpath);
  return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

int sb_dir_exists(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 0;
  DWORD a = GetFileAttributesW(wpath);
  return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

int sb_path_is_dir(const char *posix) { return sb_dir_exists(posix); }

long long sb_file_size(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return -1;
  WIN32_FILE_ATTRIBUTE_DATA d;
  if (!GetFileAttributesExW(wpath, GetFileExInfoStandard, &d)) return -1;
  return ((long long)d.nFileSizeHigh << 32) | (long long)d.nFileSizeLow;
}

long long sb_file_mtime(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return -1;
  WIN32_FILE_ATTRIBUTE_DATA d;
  if (!GetFileAttributesExW(wpath, GetFileExInfoStandard, &d) || (d.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return -1;
  return ((long long)d.ftLastWriteTime.dwHighDateTime << 32) | (long long)d.ftLastWriteTime.dwLowDateTime;
}

/* Same volume and file index: one file through two names (hard links too). */
static int file_id(const char *posix, DWORD *volume, long long *index) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 0;
  HANDLE h = CreateFileW(wpath, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  BY_HANDLE_FILE_INFORMATION info;
  int ok = GetFileInformationByHandle(h, &info) != 0;
  *volume = info.dwVolumeSerialNumber;
  *index = ((long long)info.nFileIndexHigh << 32) | (long long)info.nFileIndexLow;
  CloseHandle(h);
  return ok;
}

int sb_file_same(const char *a, const char *b) {
  DWORD va, vb;
  long long ia, ib;
  return file_id(a, &va, &ia) && file_id(b, &vb, &ib) && va == vb && ia == ib;
}

int sb_file_readonly(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 1;
  DWORD a = GetFileAttributesW(wpath);
  return a == INVALID_FILE_ATTRIBUTES || (a & FILE_ATTRIBUTE_READONLY) != 0;
}

int sb_chdir(const char *posix) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 0;
  return SetCurrentDirectoryW(wpath) != 0;
}

char *sb_path_join(const char *a, const char *b) {
  if (b == NULL) return sb_strdup(a);
  if (b[0] == '/' || b[0] == '\\' || (b[0] != 0 && b[1] == ':')) return sb_strdup(b);
  if (a == NULL || a[0] == 0) return sb_strdup(b);
  size_t n = strlen(a) + strlen(b) + 2;
  char *r = (char *)sb_alloc(n);
  int sep = a[strlen(a) - 1] != '/' && a[strlen(a) - 1] != '\\';
  snprintf(r, n, "%s%s%s", a, sep ? "/" : "", b);
  return r;
}

const char *sb_base_name(const char *path) {
  const char *last = path;
  for (const char *p = path; *p != 0; p++) {
    if (*p == '/' || *p == '\\') last = p + 1;
  }
  return last;
}

char *sb_dir_name(const char *path) {
  const char *last = NULL;
  for (const char *p = path; *p != 0; p++) {
    if (*p == '/' || *p == '\\') last = p;
  }
  if (last == NULL) return sb_strdup(".");
  if (last == path) return sb_strdup("/");
  return sb_strndup(path, (size_t)(last - path));
}

int sb_write_file(const char *posix, const char *data, size_t len, int append) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return 0;
  HANDLE h = CreateFileW(wpath, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                         append ? OPEN_ALWAYS : CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  if (append) SetFilePointer(h, 0, NULL, FILE_END);
  DWORD wrote = 0;
  BOOL ok = WriteFile(h, data, (DWORD)len, &wrote, NULL);
  CloseHandle(h);
  return ok && wrote == (DWORD)len;
}

/* Whole file as a NUL-terminated heap string (the caller frees it); NULL
 * when it cannot be read. Shared by the script loader and $(< file). */
char *sb_read_file(const char *posix, size_t *len) {
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(posix, wpath, MAX_PATH * 4)) return NULL;
  HANDLE h = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  /* A failed read must never execute a truncated script. Leave room for
   * one extra byte so the EOF probe does not double a file-sized buffer. */
  LARGE_INTEGER size;
  size_t cap=GetFileSizeEx(h,&size) && size.QuadPart>0 && size.QuadPart<(1LL<<30)
      ? (size_t)size.QuadPart+2 : 65536;
  char *buf=malloc(cap);
  size_t n=0;
  if (!buf) goto failed;
  for (;;) {
    if (n+1>=cap) {
      if (cap>SIZE_MAX/2) goto failed;
      char *next=realloc(buf,cap*2);
      if (!next) goto failed;
      buf=next;
      cap*=2;
    }
    DWORD got=0,want=cap-n-1>65536?65536:(DWORD)(cap-n-1);
    if (!ReadFile(h,buf+n,want,&got,NULL)) goto failed;
    if (!got) break;
    n+=got;
  }
  CloseHandle(h);
  buf[n]=0;
  if (len) *len=n;
  return buf;
failed:
  free(buf);
  CloseHandle(h);
  return NULL;
}

/* Parent process id, through the NT information class (no toolhelp snapshot,
 * no WMI). 0 when unavailable. */
DWORD sb_parent_pid(void) {
  typedef LONG (NTAPI *Query_t)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  HMODULE nt = GetModuleHandleW(L"ntdll.dll");
  Query_t query = nt != NULL ? (Query_t)(void (*)(void))GetProcAddress(nt, "NtQueryInformationProcess") : NULL;
  /* PROCESS_BASIC_INFORMATION is exactly 48 bytes (other sizes are rejected):
   * x64 layout: ExitStatus, PEB address, affinity mask, base priority, pid,
   * parent pid -- the last one at offset 40. */
  UCHAR info[48];
  ULONG got = 0;
  memset(info, 0, sizeof(info));
  if (query == NULL || query(GetCurrentProcess(), 0, info, sizeof(info), &got) != 0) return 0;
  return (DWORD)*(ULONG_PTR *)(info + 40);
}

/* Last sub-authority of the token user SID: what Windows offers as a uid. */
DWORD sb_user_rid(void) {
  HANDLE tok = NULL;
  DWORD n = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return 0;
  GetTokenInformation(tok, TokenUser, NULL, 0, &n);
  UCHAR *buf = n > 0 ? (UCHAR *)malloc(n) : NULL;
  DWORD rid = 0;
  if (buf != NULL && GetTokenInformation(tok, TokenUser, buf, n, &n)) {
    PSID sid = ((TOKEN_USER *)buf)->User.Sid;
    if (IsValidSid(sid)) {
      UCHAR count = *GetSidSubAuthorityCount(sid);
      if (count > 0) rid = *GetSidSubAuthority(sid, (DWORD)count - 1);
    }
  }
  free(buf);
  CloseHandle(tok);
  return rid;
}

/* --------------------------------------------------------- PATH resolution */

static int is_path_sep(char c) { return c == ';' || c == ':'; }

/* A ':' is a separator unless it is the drive colon of a Windows path. */
static int drive_colon_at(const char *start, const char *p) {
  if (*p != ':') return 0;
  if (p == start) return 0;
  if (!((p[-1] >= 'a' && p[-1] <= 'z') || (p[-1] >= 'A' && p[-1] <= 'Z'))) return 0;
  if (p - start != 1 && p[-2] != ';') return 0;
  return p[1] == '\\' || p[1] == '/' || p[1] == 0;
}

const char *sb_path_entry_end(const char *p) {
  const char *e = p;
  while (*e != 0) {
    if (*e == ';') break;
    if (*e == ':' && !drive_colon_at(p, e)) break;
    e++;
  }
  return e;
}

static const char *path_value(Shell *sh) {
  const char *v = sb_var_get(sh, "PATH");
  if (v != NULL) return v;
  for (int i = 0; i < sh->nvars; i++) {
    if (sb_ci_eq(sh->vars[i].name, "PATH")) return sh->vars[i].value;
  }
  return NULL;
}

static const char *pathext_value(Shell *sh) {
  const char *v = sb_var_get(sh, "PATHEXT");
  if (v != NULL) return v;
  for (int i = 0; i < sh->nvars; i++) {
    if (sb_ci_eq(sh->vars[i].name, "PATHEXT")) return sh->vars[i].value;
  }
  return ".COM;.EXE;.BAT;.CMD";
}

static char *try_exts(const char *base, Shell *sh) {
  /* Prefer PATHEXT candidates for bare names: Node ships an extensionless `npm`
   * shell script next to `npm.cmd`, and CreateProcess cannot run the former. */
  const char *slash = strrchr(base, '/');
  const char *leaf = slash != NULL ? slash + 1 : base;
  if (strchr(leaf, '.') != NULL && sb_file_exists(base)) return sb_strdup(base);
  const char *exts = pathext_value(sh);
  const char *p = exts;
  while (*p != 0) {
    const char *e = p;
    while (*e != 0 && *e != ';') e++;
    if (e > p) {
      char *ext = sb_strndup(p, (size_t)(e - p));
      char *cand = sb_strfmt("%s%s", base, ext);
      if (sb_file_exists(cand)) return cand;
      char *lower = sb_strdup(ext);
      for (char *x = lower; *x != 0; x++) if (*x >= 'A' && *x <= 'Z') *x = (char)(*x + 32);
      char *cand2 = sb_strfmt("%s%s", base, lower);
      if (sb_file_exists(cand2)) return cand2;
    }
    if (*e == 0) break;
    p = e + 1;
  }
  if (sb_file_exists(base)) return sb_strdup(base);
  return NULL;
}

char *sb_resolve_command(Shell *sh, const char *name) {
  if (name == NULL || name[0] == 0) return NULL;
  if (strchr(name, '/') != NULL || strchr(name, '\\') != NULL || name[1] == ':') {
    return try_exts(sb_strdup(name), sh);
  }
  const char *path = path_value(sh);
  if (path == NULL) return NULL;
  const char *p = path;
  while (*p != 0) {
    const char *e = sb_path_entry_end(p);
    if (e > p) {
      char *dir = sb_strndup(p, (size_t)(e - p));
      if (dir[0] == '"') {
        size_t n = strlen(dir);
        if (n >= 2 && dir[n - 1] == '"') { dir[n - 1] = 0; dir++; }
      }
      char *base = (!dir[0]) ? sb_strdup(name) : sb_strfmt("%s/%s", dir, name);
      char *hit = try_exts(base, sh);
      if (hit != NULL) return hit;
    }
    if (*e == 0) break;
    p = e + 1;
  }
  return NULL;
}

int sb_is_bat(const char *path) {
  size_t n = strlen(path);
  if (n >= 4 && sb_ci_eq(path + n - 4, ".bat")) return 1;
  if (n >= 4 && sb_ci_eq(path + n - 4, ".cmd")) return 1;
  return 0;
}

/* --------------------------------------------------------------- spawning */

static void append_arg(Sbuf *b, const char *arg) {
  if (b->len > 0) sbuf_addc(b, ' ');
  size_t n = strlen(arg);
  int need = n == 0;
  for (size_t i = 0; i < n && !need; i++) {
    if (arg[i] == ' ' || arg[i] == '\t' || arg[i] == '"') need = 1;
  }
  if (!need) { sbuf_add(b, arg, n); return; }
  sbuf_addc(b, '"');
  size_t backslashes = 0;
  for (size_t i = 0; ; i++) {
    char c = arg[i];
    if (c == '\\') { backslashes++; continue; }
    if (c == '"') {
      for (size_t k = 0; k < backslashes * 2 + 1; k++) sbuf_addc(b, '\\');
      sbuf_addc(b, '"');
      backslashes = 0;
      continue;
    }
    if (c == 0) {
      for (size_t k = 0; k < backslashes * 2; k++) sbuf_addc(b, '\\');
      break;
    }
    for (size_t k = 0; k < backslashes; k++) sbuf_addc(b, '\\');
    backslashes = 0;
    sbuf_addc(b, c);
  }
  sbuf_addc(b, '"');
}

static HANDLE std_handle(DWORD id) {
  HANDLE h = GetStdHandle(id);
  if (h == NULL || h == INVALID_HANDLE_VALUE) {
    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    h = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                    &sa, OPEN_EXISTING, 0, NULL);
  }
  if (h != NULL) SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  return h;
}

char *sb_self_path(void) {
  wchar_t buf[MAX_PATH * 4];
  DWORD n = GetModuleFileNameW(NULL, buf, MAX_PATH * 4);
  if (n == 0) return sb_strdup("streambash.exe");
  return sb_utf8(buf);
}

static void proc_store(DWORD pid, HANDLE h);

int sb_spawn(Shell *sh, char **argv, int argc, IO *io, const char *cwd, DWORD *pid_out) {
  if (argc <= 0) return 1;
  return sb_spawn_resolved(sh,argv,argc,io,cwd,pid_out,sb_resolve_command(sh,argv[0]));
}

/* Resolution is reusable for one launch only, never across cwd/PATH changes. */
/* Windows does not dispatch shebang files. Restrict native interpretation to
 * shell scripts, including extensionless tools with a known interpreter line.
 * Never tokenize arbitrary shebang strings as commands or affect .cmd/.exe. */
static const char *shell_script_flags(const char *path) {
  const char *leaf=path;
  for (const char *p=path;*p;p++) if (*p=='\\' || *p=='/') leaf=p+1;
  const char *ext=strrchr(leaf,'.');
  if (ext && _stricmp(ext,".sh") && _stricmp(ext,".bash")) return NULL;
  wchar_t file[MAX_PATH*4];
  if (!sb_expand_path(path,file,MAX_PATH*4)) return NULL;
  HANDLE h=CreateFileW(file,GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                       NULL,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,NULL);
  if (h==INVALID_HANDLE_VALUE) return NULL;
  char header[256];
  DWORD got=0;
  int ok=GetFileType(h)==FILE_TYPE_DISK && ReadFile(h,header,sizeof(header)-1,&got,NULL);
  CloseHandle(h);
  if (!ok || memchr(header,0,got)) return NULL;
  header[got]=0;
  if (strncmp(header,"#!",2)) return ext ? "" : NULL;
  size_t end=strcspn(header,"\r\n");
  if (end==sizeof(header)-1) return NULL;
  header[end]=0;
  char *save=NULL;
  char *shell=strtok_s(header+2," \t",&save);
  if (shell && !strcmp(shell,"/usr/bin/env")) shell=strtok_s(NULL," \t",&save);
  if (!shell || (strcmp(shell,"bash") && strcmp(shell,"sh") && strcmp(shell,"/bin/bash") &&
      strcmp(shell,"/bin/sh") && strcmp(shell,"/usr/bin/bash") && strcmp(shell,"/usr/bin/sh"))) return NULL;
  char *flags=strtok_s(NULL," \t",&save);
  if (!flags) return "";
  if (flags[0]!='-' || !flags[1] || strspn(flags+1,"euxfC")!=strlen(flags+1) ||
      strtok_s(NULL," \t",&save)) return NULL;
  return sb_strdup(flags);
}

int sb_spawn_resolved(Shell *sh,char **argv,int argc,IO *io,const char *cwd,DWORD *pid_out,const char *resolved) {
  if (resolved == NULL) {
    io_eprintf(io, "streambash: %s: command not found\n", argv[0]);
    return 1;
  }
  const char *script_flags=shell_script_flags(resolved);
  if (script_flags) {
    char **child=sb_alloc(sizeof(char *)*(size_t)(argc+5));
    int n=0;
    child[n++]=sb_self_path();
    if (sh->no_fallback) child[n++]="--no-fallback";
    if (*script_flags) child[n++]=(char *)script_flags;
    child[n++]="--";
    child[n++]=(char *)resolved;
    for (int i=1;i<argc;i++) child[n++]=argv[i];
    child[n]=NULL;
    argv=child;
    argc=n;
    resolved=child[0];
  }
  /* PATH 拼出来的路径可能混用 `/`（如 C:\Windows\System32/cmd.exe）。cmd.exe 会
   * 把 argv[0] 里的正斜杠当成开关，直接报“命令语法不正确”，所以 spawn 前统一
   * 换成反斜杠。 */
  wchar_t expanded[MAX_PATH*4];
  if (*resolved=='/' && sb_expand_path(resolved,expanded,MAX_PATH*4)) resolved=sb_utf8(expanded);
  if (!resolved) return 1;
  char *winpath = sb_strdup(resolved);
  for (char *p = winpath; *p != 0; p++) if (*p == '/') *p = '\\';

  Sbuf cmd;
  sbuf_init(&cmd);
  const char *application = winpath;
  int is_bat = sb_is_bat(winpath);
  if (is_bat) {
    const char *comspec = sb_getenv("COMSPEC");
    if (comspec == NULL || comspec[0] == 0) comspec = "C:\\Windows\\System32\\cmd.exe";
    application = comspec;
    for (int i = 0; i < argc; i++) {
      const char *arg = i == 0 ? winpath : argv[i];
      if (strpbrk(arg, "\"%!\r\n") != NULL) {
        io_eprintf(io, "streambash: unsupported characters in Windows batch arguments\n");
        return 1;
      }
    }
    append_arg(&cmd, comspec);
    append_arg(&cmd, "/d");
    append_arg(&cmd, "/v:off");
    append_arg(&cmd, "/s");
    append_arg(&cmd, "/c");
    sbuf_addc(&cmd, ' ');
    sbuf_addc(&cmd, '"');
    for (int i = 0; i < argc; i++) {
      if (i > 0) sbuf_addc(&cmd, ' ');
      sbuf_addc(&cmd, '"');
      sbuf_adds(&cmd, i == 0 ? winpath : argv[i]);
      sbuf_addc(&cmd, '"');
    }
    sbuf_addc(&cmd, '"');
  } else {
    append_arg(&cmd, winpath);
    for (int i = 1; i < argc; i++) append_arg(&cmd, argv[i]);
  }

  wchar_t *wcmd = sb_wide(cmd.p == NULL ? "" : cmd.p);
  wchar_t *wapp = sb_wide(application);
  free(cmd.p);

  Sbuf env;
  sbuf_init(&env);
  sb_export_env(sh, &env);
  wchar_t *wenv = NULL;
  if (env.p != NULL) {
    int wn = MultiByteToWideChar(CP_UTF8, 0, env.p, (int)env.len + 1, NULL, 0);
    if (wn > 0) {
      wenv = (wchar_t *)sb_alloc((size_t)wn * sizeof(wchar_t));
      MultiByteToWideChar(CP_UTF8, 0, env.p, (int)env.len + 1, wenv, wn);
    }
    free(env.p);
  }

  wchar_t *wcwd = NULL;
  if (cwd != NULL) wcwd = sb_wide(cwd);

  HANDLE handles[3];
  handles[0] = io != NULL && io->in != NULL ? io->in : std_handle(STD_INPUT_HANDLE);
  handles[1] = io != NULL && io->out != NULL ? io->out : std_handle(STD_OUTPUT_HANDLE);
  handles[2] = io != NULL && io->err != NULL ? io->err : std_handle(STD_ERROR_HANDLE);
  for (int i = 0; i < 3; i++) {
    if (handles[i] == INVALID_HANDLE_VALUE) handles[i] = NULL;
    if (handles[i] != NULL) SetHandleInformation(handles[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  }

  STARTUPINFOEXW si;
  ZeroMemory(&si, sizeof(si));
  si.StartupInfo.cb = sizeof(si);
  si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  si.StartupInfo.hStdInput = handles[0];
  si.StartupInfo.hStdOutput = handles[1];
  si.StartupInfo.hStdError = handles[2];

  /* 句柄列表不允许重复（`2>&1` 会让 out/err 指向同一句柄），也不允许 NULL；
   * 重复项会让 CreateProcess 直接返回 ERROR_INVALID_PARAMETER(87)。 */
  HANDLE unique[3];
  DWORD unique_n = 0;
  for (int i = 0; i < 3; i++) {
    if (handles[i] == NULL) continue;
    int dup = 0;
    for (DWORD k = 0; k < unique_n; k++) if (unique[k] == handles[i]) dup = 1;
    if (!dup) unique[unique_n++] = handles[i];
  }

  LPPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
  SIZE_T attr_size = 0;
  DWORD flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
  /* Children must not open a window when the plugin has no console. */
  if ((io && (io->in || io->out || io->err)) || !GetConsoleCP()) flags |= CREATE_NO_WINDOW;
  InitializeProcThreadAttributeList(NULL, 1, 0, &attr_size);
  if (attr_size > 0 && unique_n > 0) {
    attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)sb_alloc(attr_size);
    if (InitializeProcThreadAttributeList(attrs, 1, 0, &attr_size)) {
      if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                     unique, unique_n * sizeof(HANDLE), NULL, NULL)) {
        DeleteProcThreadAttributeList(attrs);
        attrs = NULL;
      }
    } else {
      attrs = NULL;
    }
  }
  si.lpAttributeList = attrs;
  if (attrs != NULL) flags |= EXTENDED_STARTUPINFO_PRESENT;

  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));
  sb_init_job(sh); /* no job handle needed for builtin-only commands */
  BOOL ok = CreateProcessW(wapp, wcmd, NULL, NULL, TRUE, flags, wenv, wcwd,
                           (STARTUPINFOW *)&si, &pi);
  if (attrs != NULL) DeleteProcThreadAttributeList(attrs);
  if (!ok) {
    DWORD err = GetLastError();
    io_eprintf(io, "streambash: cannot start %s (Windows error %lu)\n", resolved, (unsigned long)err);
    return 1;
  }
  if (sh->job != NULL) AssignProcessToJobObject(sh->job, pi.hProcess);
  ResumeThread(pi.hThread);
  CloseHandle(pi.hThread);
  proc_store(pi.dwProcessId, pi.hProcess);
  if (pid_out != NULL) *pid_out = pi.dwProcessId;
  return 0;
}

/* ------------------------------------------------------------------ wait */

void sb_set_deadline(Shell *sh, DWORD ms) {
  sh->deadline = ms == 0 ? 0 : GetTickCount64() + ms;
}

int sb_expired(Shell *sh) {
  if (sh->deadline == 0) return 0;
  return GetTickCount64() >= sh->deadline;
}

void sb_kill_job(Shell *sh, int code) {
  if (sh->job != NULL) {
    TerminateJobObject(sh->job, (UINT)code);
  }
}

static void kill_process(DWORD pid, int code) {
  HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
  if (h != NULL) {
    TerminateProcess(h, (UINT)code);
    CloseHandle(h);
  }
}

/* 进程句柄登记表。
 *
 * sb_spawn 之后立刻 CloseHandle(hProcess) 再按 PID 用 OpenProcess 重开，存在
 * 一个致命竞态：短命进程（false/true/echo）在内核对象被回收后再按 PID 打开会
 * 失败，于是 `set -o pipefail; false | true` 偶发得到 127。这里把 spawn 的进程
 * 句柄保留下来，wait 时按 PID 取回；只有在表里找不到时才退回 OpenProcess。 */
#define SB_MAX_PROCS 256
static struct { DWORD pid; HANDLE h; } g_procs[SB_MAX_PROCS];

static void proc_store(DWORD pid, HANDLE h) {
  /* An exited child remains waitable. Only its waiter may release it. */
  for (int i = 0; i < SB_MAX_PROCS; i++) {
    if (g_procs[i].h == NULL) { g_procs[i].pid = pid; g_procs[i].h = h; return; }
  }
  /* 表满（极端情况）：直接关闭最旧条目的句柄，退化为按 PID 等待。 */
  CloseHandle(g_procs[0].h);
  g_procs[0].pid = pid;
  g_procs[0].h = h;
}

/* 取回登记表里的进程句柄（所有权转移给调用者）。找不到时返回 NULL。 */
HANDLE sb_take_proc_handle(DWORD pid) {
  for (int i = 0; i < SB_MAX_PROCS; i++) {
    if (g_procs[i].h != NULL && g_procs[i].pid == pid) {
      HANDLE h = g_procs[i].h;
      g_procs[i].h = NULL;
      g_procs[i].pid = 0;
      return h;
    }
  }
  return NULL;
}

int sb_wait(Shell *sh, DWORD pid, int *status) {
  HANDLE h = sb_take_proc_handle(pid);
  if (h == NULL) h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (h == NULL) {
    if (status != NULL) *status = 127;
    return 0;
  }
  DWORD wait_ms = INFINITE;
  if (sh->deadline != 0) {
    ULONGLONG now = GetTickCount64();
    if (now >= sh->deadline) wait_ms = 0;
    else wait_ms = (DWORD)(sh->deadline - now);
  }
  DWORD r = WaitForSingleObject(h, wait_ms);
  if (r == WAIT_TIMEOUT) {
    sh->timed_out = 1;
    sb_kill_job(sh, 124);
    kill_process(pid, 124);
    WaitForSingleObject(h, 3000);
    CloseHandle(h);
    if (status != NULL) *status = 124;
    io_eprintf(&SB_IO_STD, "streambash: timed out; process tree killed\n");
    return -1;
  }
  DWORD code = 127;
  if (r == WAIT_OBJECT_0) GetExitCodeProcess(h, &code);
  CloseHandle(h);
  if (status != NULL) *status = (int)(code & 0x7fffffff);
  return 0;
}

void sb_init_job(Shell *sh) {
  if (sh->job != NULL) return;
  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (job == NULL) return;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION info;
  ZeroMemory(&info, sizeof(info));
  info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, sizeof(info));
  sh->job = job;
}

void sb_close_job(Shell *sh) {
  if (sh->job != NULL) {
    CloseHandle(sh->job);
    sh->job = NULL;
  }
}

/* ----------------------------------------------------------- Git fallback */

/* Exact allocation avoids MAX_PATH truncation and the wide printf runtime. */
wchar_t *sb_wappend(const wchar_t *base,const wchar_t *tail) {
  size_t n=wcslen(base),m=wcslen(tail)+1;
  wchar_t *s=sb_alloc((n+m)*sizeof(*s));
  memcpy(s,base,n*sizeof(*s));
  memcpy(s+n,tail,m*sizeof(*s));
  return s;
}

static int ends_with(const wchar_t *path,const wchar_t *suffix) {
  size_t n=wcslen(path),len=wcslen(suffix);
  return n>=len && !_wcsicmp(path+n-len,suffix);
}

static int bash_ok(const wchar_t *path) {
  if (!path || !*path) return 0;
  DWORD a=GetFileAttributesW(path);
  return a!=INVALID_FILE_ATTRIBUTES && !(a&FILE_ATTRIBUTE_DIRECTORY)
      && !ends_with(path,L"\\Windows\\System32\\bash.exe");
}

static char *bash_candidate(wchar_t *path) {
  if (!path) return NULL;
  for (wchar_t *p=path;*p;p++) if (*p=='/') *p='\\';
  if (!bash_ok(path)) return NULL;
  if (ends_with(path,L"\\bin\\bash.exe") && !ends_with(path,L"\\usr\\bin\\bash.exe")) {
    size_t i=wcslen(path)-wcslen(L"\\bin\\bash.exe");
    path[i]=0;
    wchar_t *real=sb_wappend(path,L"\\usr\\bin\\bash.exe");
    path[i]='\\';
    if (bash_ok(real)) return sb_utf8(real);
  }
  return sb_utf8(path);
}

char *sb_find_git_bash(void) {
  static char *cached;
  static int done;
  if (done) return cached;
  done = 1;
  const char *env = sb_getenv("STREAMBASH_BASH");
  if (env && *env) return cached=bash_candidate(sb_wide(env));
  HKEY hives[2] = { HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER };
  const wchar_t *subs[2] = { L"SOFTWARE\\GitForWindows", L"SOFTWARE\\WOW6432Node\\GitForWindows" };
  for (int h = 0; h < 2; h++) {
    for (int s = 0; s < 2; s++) {
      wchar_t root[MAX_PATH * 4];
      DWORD size = sizeof(root);
      if (RegGetValueW(hives[h], subs[s], L"InstallPath", RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                       NULL, root, &size) != ERROR_SUCCESS) continue;
      cached=bash_candidate(sb_wappend(root,L"\\usr\\bin\\bash.exe"));
      if (cached) return cached;
    }
  }
  const char *roots_env[5] = { "ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA", "USERPROFILE" };
  for (int i = 0; i < 5; i++) {
    const char *root = sb_getenv(roots_env[i]);
    if (root == NULL || root[0] == 0) continue;
    const char *suffixes[3] = { "/Git/usr/bin/bash.exe", "/Git/bin/bash.exe", "/scoop/apps/git/current/usr/bin/bash.exe" };
    for (int k = 0; k < 3; k++) {
      char *cand = sb_strfmt("%s%s", root, suffixes[k]);
      cached=bash_candidate(sb_wide(cand));
      if (cached) return cached;
    }
  }
  const char *path = sb_getenv("PATH");
  if (path != NULL) {
    char *copy = sb_strdup(path);
    char *p = copy;
    while (*p != 0) {
      char *e = p;
      while (*e != 0 && *e != ';') e++;
      char save = *e;
      *e = 0;
      if (*p && (p[1]==':' || *p=='\\' || *p=='/')) {
        const char *names[]={"/bash.exe","/usr/bin/bash.exe","/../usr/bin/bash.exe"};
        for (int k=0;k<3;k++) {
          cached=bash_candidate(sb_wide(sb_strfmt("%s%s",p,names[k])));
          if (cached) return cached;
        }
      }
      if (save == 0) break;
      p = e + 1;
    }
  }
  /* Do not search the active workspace for a fallback interpreter. */
  return NULL;
}

int sb_run_git_bash(Shell *sh,const char *script,char **args,int count,IO *io,int *status) {
  char *bash=sb_find_git_bash();
  if (!bash) return 0;
  char **argv=sb_alloc(sizeof(char *)*(count+16));
  int n=0;
  argv[n++]=bash;
  argv[n++]="--noprofile";
  argv[n++]="--norc";
  if (script) {
    if (sh->opt_e) argv[n++]="-e";
    if (sh->opt_u) argv[n++]="-u";
    if (sh->flags & SB_NOGLOB) argv[n++]="-f";
    if (sh->flags & SB_NOCLOBBER) argv[n++]="-C";
    if (sh->opt_pipefail) { argv[n++]="-o"; argv[n++]="pipefail"; }
  }
  argv[n++]="-c";
  argv[n++]=script ? (char *)script : "PATH=/usr/bin:/mingw64/bin:$PATH; \"$@\"";
  argv[n++]=sh->arg0 ? sh->arg0 : "streambash";
  for (int i=0;i<count;i++) argv[n++]=args[i];
  argv[n]=NULL;
  DWORD pid;
  if (sb_spawn_resolved(sh,argv,n,io,NULL,&pid,bash)) return 0;
  int st = 127;
  if (sb_wait(sh, pid, &st) != 0) st = 124;
  /* Windows loader failures are not a Bash exit status. */
  if (st >= 0x40000000) {
    io_eprintf(io, "streambash: Git Bash failed to initialize (Windows status 0x%08lx)\n",
               (unsigned long)((DWORD)st | 0x80000000u));
    return 0;
  }
  if (status != NULL) *status = st;
  return 1;
}
