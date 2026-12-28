#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

/* ----------------------------------------------------------------- grep */

typedef struct {
  int n, i, v, l, c, q, w, H, h, F, o, bre, recurse, icase;
  const char *pats[256];
  size_t lengths[256];
  SbRegex *rx[256];
  int npats, full;
  long limit, before, after, both;
  const char *separator;
  int emitted, context;
  IO *io;
  int status;
  int error;
  int files_seen;
  const char *filters[256], *excluded_dirs[256];
  int include[256], count, default_accept, dir_count;
} GrepCtx;

/* Last matching rule wins. An initial include makes unmatched files opt-in. */
static int grep_accept(GrepCtx *g, const char *path) {
   const char *base = sb_base_name(path);
   for (int i = g->count - 1; i >= 0; --i)
      if (sb_glob_match(g->filters[i], base, 0)) return g->include[i];
   return g->default_accept;
}

/* GNU grep matches a recursive child by basename, but an explicitly supplied
 * directory can also match a slash-delimited suffix of the operand. */
static int grep_skip_dir(const GrepCtx *g, const char *path, int depth) {
  if (!g->dir_count) return 0;
  if (depth) path = sb_base_name(path);
  else {
    size_t n = strlen(path);
    while (n > 1 && path[n-1] == '/') --n;
    if (path[n]) path = sb_strndup(path, n);
  }
  for (;;) {
    for (int i = 0; i < g->dir_count; ++i)
      if (sb_glob_match(g->excluded_dirs[i], path, 0)) return 1;
    const char *sep = strpbrk(path, "/\\");
    if (!sep || !sep[1]) return 0;
    path = sep + 1;
  }
}

/* All matching modes share the same selection logic, including -w and -o.
 * Keep literal searches out of the regex compiler. */
static int grep_span(GrepCtx *g, const char *line, size_t pos, size_t *so, size_t *eo) {
  int found = 0;
  for (int k=0; k<g->npats; k++) {
    size_t a=0,b=0;
    if (g->F) {
      const char *s = line+pos, *pat = g->pats[k];
      size_t m = g->lengths[k];
      if (g->full && pos) continue;
      for (;;) {
        if (!g->icase) s = strstr(s,pat);
        else while (*s && _strnicmp(s,pat,m)) s++;
        if (!s || (!*s && m)) break;
        a = (size_t)(s-line); b = a+m;
        if (g->full && (a || line[b])) break;
        if (!g->w || ((!a || !sb_word_byte(line[a-1])) && !sb_word_byte(line[b]))) goto matched;
        if (!*s) break;
        s++;
      }
      continue;
    }
    if (!sb_regex_find(g->rx[k],line,pos,g->w,g->full,so?&a:NULL,eo?&b:NULL)) continue;
matched:
    if (!so) return 1;
    if (!found || a < *so || (a == *so && b > *eo)) { *so=a; *eo=b; }
    found = 1;
  }
  return found;
}

static void grep_prefix(GrepCtx *g, const char *label, long lineno) {
  if (g->H || (!g->h && g->files_seen>1)) io_printf(g->io,"%s:",label);
  if (g->n && lineno) io_printf(g->io,"%ld:",lineno);
}

/* Allocate only the preceding lines that actually exist. Reuse buffers as
 * the window advances, even for large -B values and sparse matches. */
typedef struct { Sbuf *lines; size_t head, count, cap; } Previous;

static int remember(Previous *q, size_t limit, Sbuf *line) {
  if (q->count==q->cap && q->cap<limit) {
    size_t size=q->cap ? q->cap*2 : 8;
    if (size>limit) size=limit;
    Sbuf *lines=realloc(q->lines,size*sizeof(*lines));
    if (!lines) return 0;
    memset(lines+q->cap,0,(size-q->cap)*sizeof(*lines));
    q->lines=lines;
    q->cap=size;
  }
  size_t i=(q->head+q->count)%q->cap;
  Sbuf old=q->lines[i];
  q->lines[i]=*line;
  *line=old;
  if (q->count<limit) q->count++;
  else q->head=(q->head+1)%q->cap;
  return 1;
}

static void grep_line(GrepCtx *g, Sbuf *out, const char *label, long n, const Sbuf *line, char sep) {
  if (g->H || (!g->h && g->files_seen>1)) {
    sbuf_adds(out,label);
    sbuf_addc(out,sep);
  }
  if (g->n) sbuf_addf(out,"%ld%c",n,sep);
  if (line->len) sbuf_add(out,line->p,line->len);
  end_line(g->io,out);
}

static void grep_file(GrepCtx *g, const char *path, const char *label) {
  LR r;
  if (!lr_open(&r, path, g->io)) {
    io_eprintf(g->io, "grep: %s: no such file\n", path);
    g->error = 1;
    return;
  }
  if (!label) label = "(standard input)";
  Sbuf line = {0}, out = {0};
  Previous q={0};
  long lineno=0,hits=0,tail=0,previous=0;
  LONGLONG consumed=0,stop=-1;
  while ((g->limit<0 || hits<g->limit || tail) && lr_line(&r,&line)) {
    lineno++;
    consumed+=(LONGLONG)line.len+r.newline;
    const char *s = line.p ? line.p : "";
    size_t a=0,b=0;
    int match = grep_span(g,s,0,g->o?&a:NULL,g->o?&b:NULL);
    if (match == g->v) {
      if (tail) {
        tail--;
        if (!g->o) grep_line(g,&out,label,lineno,&line,'-');
      } else if (g->before && !(g->c || g->l || g->q || g->o) && !remember(&q,g->before,&line)) {
        g->error=1;
        break;
      }
      continue;
    }
    if (hits==g->limit) break;
    hits++;
    g->status=0;
    if (hits==g->limit) stop=consumed;
    if (g->q) break;
    if (g->l) { io_printf(g->io,"%s\n",label); break; }
    if (g->c) continue;
    if (g->context && g->emitted && g->separator &&
        (!previous || (long long)lineno-previous-1>(long long)g->before+g->after)) {
      sbuf_adds(&out,g->separator);
      end_line(g->io,&out);
    }
    previous=lineno;
    g->emitted=1;
    tail=g->after;
    if (!g->o) {
      for (size_t j=0;j<q.count;j++) {
        grep_line(g,&out,label,lineno-(long)(q.count-j),&q.lines[(q.head+j)%q.cap],'-');
      }
      q.head=q.count=0;
      grep_line(g,&out,label,lineno,&line,':');
    } else if (!g->v) {
      flush_lines(g->io,&out);
      do {
        if (a==b) {
          if (!s[b]) break;
          b++;
        } else {
          grep_prefix(g,label,lineno);
          io_write(g->io,s+a,b-a);
          io_writes(g->io,"\n");
        }
      } while (grep_span(g,s,b,&a,&b));
    }
  }
  flush_lines(g->io,&out);
  for (size_t j=0;j<q.cap;j++) free(q.lines[j].p);
  free(q.lines);
  free(out.p);
  if (g->c && !g->l && !g->q) {
    grep_prefix(g,label,0);
    io_printf(g->io,"%ld\n",hits);
  }
  if (r.error) g->error=1;
  /* Restore regular stdin to the last hit, even with trailing context. */
  if (!r.close_me && stop>=0 && GetFileType(r.h)==FILE_TYPE_DISK) {
    LARGE_INTEGER back;
    back.QuadPart=stop-consumed+(LONGLONG)r.pos-(LONGLONG)r.len;
    if (!SetFilePointerEx(r.h,back,NULL,FILE_CURRENT)) g->error=1;
  }
  free(line.p);
  lr_close(&r);
}

static void grep_walk(GrepCtx *g, const char *path, int depth) {
  if (depth > 32) return;
  DWORD a = 0;
  if (!attrs_of(path, &a) || (a & FILE_ATTRIBUTE_REPARSE_POINT)) return;
  if ((a & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      if (!grep_accept(g, path)) return;
      g->files_seen++;
    grep_file(g, path, path);
    return;
  }
  if (grep_skip_dir(g, path, depth)) return;
  wchar_t wpath[MAX_PATH * 4];
  if (!sb_expand_path(path, wpath, MAX_PATH * 4)) return;
  wchar_t *mask=sb_wappend(wpath,L"\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(mask, &fd);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    char *name = sb_utf8(fd.cFileName);
    char *child = sb_strfmt("%s/%s", path, name);
    if (g->q && !g->status) break;
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) grep_walk(g, child, depth + 1);
      else if (grep_accept(g, name)) { g->files_seen++; grep_file(g, child, child); }
  } while (FindNextFileW(h, &fd));
  FindClose(h);
}

static int context_count(GrepCtx *g,char opt,const char *s) {
  if (!s || !*s || strspn(s,"0123456789")!=strlen(s)) {
    io_ewrites(g->io,"grep: invalid context length\n");
    return 0;
  }
  long n=strtol(s,NULL,10);
  if (opt=='A') g->after=n;
  else if (opt=='B') g->before=n;
  else g->both=n;
  g->context=1;
  return 1;
}

int u_grep(Shell *sh, char **argv, int argc, IO *io) {
  (void)sh;
  GrepCtx g;
  memset(&g, 0, sizeof(g));
  g.io = io;
  g.status = 1;
  g.bre = 1; /* grep 默认 BRE；-E/-F 关闭 */
  g.limit = g.before = g.after = -1;
  g.separator="--";
  const char *files[256];
  int nfiles = 0;
   int options = 1;
   g.default_accept = 1;
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
      if (options && !strcmp(a, "--")) { options = 0; continue; }
      if (options && a[0]=='-' && a[1]>='0' && a[1]<='9') {
        if (!context_count(&g,'C',a+1)) return 2;
        continue;
      }
      if (options && !strncmp(a, "--", 2)) {
         static const char *names[]={"--after-context","--before-context","--context","--group-separator"};
         if (!strcmp(a,"--no-group-separator")) { g.separator=NULL; continue; }
         for (int j=0;j<4;j++) {
           size_t len=strlen(names[j]);
           if (!strncmp(a,names[j],len) && (!a[len] || a[len]=='=')) {
             const char *v=a[len] ? a+len+1 : (++i<argc ? argv[i] : NULL);
             if (j==3) { if (!v) return 2; g.separator=v; }
             else if (!context_count(&g,"ABC"[j],v)) return 2;
             goto next_arg;
           }
         }
         if (!strncmp(a, "--exclude-dir", 13) && (!a[13] || a[13] == '=')) {
           const char *dir = a[13] ? a + 14 : (++i < argc ? argv[i] : NULL);
           if (!dir || g.dir_count == 256) {
             io_ewrites(io, "grep: missing directory glob or too many filters\n");
             return 2;
           }
           size_t len = strlen(dir);
           while (len && dir[len-1] == '/') --len;
           if (len) g.excluded_dirs[g.dir_count++] = dir[len] ? sb_strndup(dir, len) : dir;
           continue;
         }
         int include = !strncmp(a, "--include", 9);
         if ((!include && strncmp(a, "--exclude", 9)) || (a[9] && a[9] != '=')) {
            io_eprintf(io, "grep: unsupported option: %s\n", a);
            return 2;
         }
         const char *glob = a[9] ? a + 10 : (++i < argc ? argv[i] : NULL);
         if (!glob || !*glob || g.count >= 256) {
            io_ewrites(io, "grep: missing glob or too many filters\n");
            return 2;
         }
         if (!g.count) g.default_accept = !include;
         g.filters[g.count] = glob;
         g.include[g.count++] = include;
         continue;
      }
      if (options && a[0] == '-' && a[1] != 0) {
      for (const char *p = a + 1; *p != 0; p++) {
        switch (*p) {
          case 'n': g.n = 1; break;
          case 'i': g.icase = 1; break;
          case 'v': g.v = 1; break;
          case 'l': g.l = 1; break;
          case 'c': g.c = 1; break;
          case 'q': g.q = 1; break;
          case 'w': g.w = 1; break;
          case 'H': g.H = 1; g.h = 0; break;
          case 'h': g.h = 1; g.H = 0; break;
          case 'o': g.o = 1; break;
          case 'F': g.F = 1; break;
          case 'E': g.F = 0; g.bre = 0; break;
          case 'G': g.F = 0; g.bre = 1; break;
          case 'r': case 'R': g.recurse = 1; break;
          case 'A': case 'B': case 'C': {
            const char *v=p[1] ? p+1 : (++i<argc ? argv[i] : NULL);
            if (!context_count(&g,*p,v)) return 2;
            goto next_arg;
          }
          case 'e': case 'm': {
            const char *v = p[1] ? p+1 : (++i < argc ? argv[i] : NULL);
            if (!v) { io_eprintf(io,"grep: -%c requires a value\n",*p); return 2; }
            if (*p == 'e') {
              if (g.npats==256) return 2;
              g.pats[g.npats++]=v;
            } else {
              if (!*v || strspn(v,"0123456789") != strlen(v)) return 2;
              g.limit=strtol(v,NULL,10);
            }
            goto next_arg;
          }
          case 'x': g.full=1; break;
          default: io_eprintf(io,"grep: unsupported option: -%c\n",*p); return 2;
        }
      }
next_arg:
      continue;
    }
    if (!g.npats) { g.pats[g.npats++]=a; continue; }
    if (nfiles==256) { io_ewrites(io,"grep: too many files\n"); return 2; }
    files[nfiles++] = a;
  }
  if (!g.npats) {
    io_ewrites(io,"grep: missing pattern\n");
    return 2;
  }
  /* Plain patterns need no regex machine. Keep escapes, metacharacters and
   * case folding on the regular path, including malformed regex diagnostics. */
  if (!g.F && !g.icase) {
    g.F = 1;
    for (int k=0; k<g.npats; k++)
      if (strpbrk(g.pats[k],"\\.^$*+?()[]{}|")) { g.F=0; break; }
  }
  if (g.F) for (int k=0; k<g.npats; k++) g.lengths[k]=strlen(g.pats[k]);
  if (!g.F) for (int k=0; k<g.npats; k++) {
    g.rx[k] = sb_regex_compile(g.bre ? bre_to_ere(g.pats[k]) : g.pats[k],g.icase);
    if (!g.rx[k]) { io_ewrites(io,"grep: invalid regular expression\n"); return 2; }
  }
  if (g.before<0) g.before=g.both;
  if (g.after<0) g.after=g.both;
  if (!nfiles) files[nfiles++] = g.recurse ? "." : "-";
  g.files_seen = nfiles;
  for (int i=0; i<nfiles && !(g.q && !g.status); i++) {
    if (!strcmp(files[i],"-")) { grep_file(&g,"-",NULL); continue; }
    DWORD a=0;
    if (attrs_of(files[i],&a) && (a & FILE_ATTRIBUTE_DIRECTORY) && g.recurse) {
      g.files_seen=2;
      grep_walk(&g,files[i],0);
    } else if (grep_accept(&g,files[i])) grep_file(&g,files[i],files[i]);
  }
  if (g.q && !g.status) return 0;
  return g.error ? 2 : g.status;
}
