#include "sb.h"
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>

static int posix_class_match(const wchar_t *name, size_t n, wchar_t c) {
  if (n == 5 && wcsncmp(name, L"alpha", 5) == 0) return iswalpha((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"digit", 5) == 0) return iswdigit((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"alnum", 5) == 0) return iswalnum((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"space", 5) == 0) return iswspace((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"upper", 5) == 0) return iswupper((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"lower", 5) == 0) return iswlower((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"blank", 5) == 0) return c == L' ' || c == L'\t';
  if (n == 5 && wcsncmp(name, L"punct", 5) == 0) return iswpunct((wint_t)c) != 0;
  if (n == 6 && wcsncmp(name, L"xdigit", 6) == 0) return iswxdigit((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"cntrl", 5) == 0) return iswcntrl((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"graph", 5) == 0) return iswgraph((wint_t)c) != 0;
  if (n == 5 && wcsncmp(name, L"print", 5) == 0) return iswprint((wint_t)c) != 0;
  return 0;
}

static wchar_t fold(wchar_t c,int nocase) { return nocase ? towlower(c) : c; }

/* Match one bracket expression. Leave an unclosed '[' literal. */
static size_t bracket(const wchar_t *p,const unsigned char *q,wchar_t c,int nocase,int *hit) {
  size_t i=1;
  int negate=!q[i] && (p[i]=='!' || p[i]=='^');
  if (negate) i++;
  size_t start=i;
  int matched=0;
  while (p[i] && (p[i]!=']' || q[i] || i==start)) {
    if (!q[i] && p[i]=='[' && p[i+1]==':') {
      const wchar_t *end=wcsstr(p+i+2,L":]");
      if (end) {
        matched|=posix_class_match(p+i+2,end-(p+i+2),c);
        i=(size_t)(end-p)+2;
        continue;
      }
    }
    wchar_t lo=fold(p[i++],nocase);
    if (p[i]=='-' && !q[i] && p[i+1] && p[i+1]!=']') {
      matched|=fold(c,nocase)>=lo && fold(c,nocase)<=fold(p[i+1],nocase);
      i+=2;
    } else matched|=lo==fold(c,nocase);
  }
  *hit=p[i] ? matched!=negate : c=='[';
  return p[i] ? i+1 : 1;
}

/* Backtrack only to the last star, never recursively across all combinations. */
static int wmatch(const wchar_t *p,const unsigned char *q,const wchar_t *s,int nocase) {
  size_t i=0,star=0;
  const wchar_t *retry=NULL;
  while (*s) {
    if (!q[i] && p[i]=='*') { star=++i; retry=s; continue; }
    int hit=0;
    size_t width=1;
    if (!q[i] && p[i]=='[') width=bracket(p+i,q+i,*s,nocase,&hit);
    else hit=(!q[i] && p[i]=='?') || fold(p[i],nocase)==fold(*s,nocase);
    if (hit) { i+=width; s++; }
    else if (retry) { s=++retry; i=star; }
    else return 0;
  }
  while (!q[i] && p[i]=='*') i++;
  return !p[i];
}

typedef struct { char **v; int n, cap; } SList;

static void slist_push(SList *l, char *s) {
  if (l->n + 1 >= l->cap) {
    l->cap = l->cap == 0 ? 16 : l->cap * 2;
    char **next = (char **)sb_alloc(sizeof(char *) * (size_t)l->cap);
    if (l->n > 0) memcpy(next, l->v, sizeof(char *) * (size_t)l->n);
    l->v = next;
  }
  l->v[l->n++] = s;
}
static int field_cmp(const void *a, const void *b) {
  const Field *fa = (const Field *)a;
  const Field *fb = (const Field *)b;
  return strcmp(fa->v, fb->v);
}

/* Turn `/c/...` into `C:/...`, `/tmp/...` into the temp dir, `~` already handled. */
static char *glob_rootify(const char *in) {
  if (in[0] == '/' && in[1] != 0 && in[2] == '/' && ((in[1] >= 'a' && in[1] <= 'z') || (in[1] >= 'A' && in[1] <= 'Z'))) {
    char drive = (char)((in[1] >= 'a' ? in[1] - 32 : in[1]));
    return sb_strfmt("%c:%s", drive, in + 2);
  }
  if (strcmp(in, "/") == 0) {
    char *cwd = sb_getcwd();
    char drive = cwd[0];
    return sb_strfmt("%c:/", drive);
  }
  if (strncmp(in, "/tmp/", 5) == 0) {
    const char *t = sb_getenv("TEMP");
    if (t == NULL) t = sb_getenv("TMP");
    if (t != NULL) {
      char *p = sb_strfmt("%s/%s", t, in + 5);
      for (char *x = p; *x != 0; x++) if (*x == '\\') *x = '/';
      return p;
    }
  }
  if (in[0] == '/') {
    char *cwd = sb_getcwd();
    char drive = cwd[0];
    return sb_strfmt("%c:%s", drive, in);
  }
  return sb_strdup(in);
}


static char *joined(const char *dir,const char *name) {
  if (!*dir) return sb_strdup(name);
  return sb_strfmt("%s%s%s",dir,dir[strlen(dir)-1]=='/'?"":"/",name);
}

/* Enumerate one component. For globstar the worklist contains only ordinary
 * directories. Do not follow junctions or symlinks into another tree. */
static void matches(Shell *sh,const char *dir,const wchar_t *pattern,unsigned char *quote,
                    int recursive,int more,SbExt *ext,SList *out) {
  SList todo={0};
  slist_push(&todo,(char *)dir);
  for (int i=0;i<todo.n;i++) {
    dir=todo.v[i];
    if (recursive && more) slist_push(out,(char *)dir);
    wchar_t mask[MAX_PATH*4];
    if (!sb_expand_path(joined(dir,"*"),mask,MAX_PATH*4)) continue;
    WIN32_FIND_DATAW fd;
    HANDLE h=FindFirstFileW(mask,&fd);
    if (h==INVALID_HANDLE_VALUE) continue;
    do {
      if (sb_expired(sh)) { sh->timed_out=sh->exit_requested=1; sh->exit_code=124; break; }
      const wchar_t *name=fd.cFileName;
      if (!wcscmp(name,L".") || !wcscmp(name,L"..")) continue;
      int hidden=*name=='.' && !(sh->flags&SB_DOTGLOB);
      char *utf8=NULL;
      if (ext) {
        char buf[4*MAX_PATH+4];
        int bytes=WideCharToMultiByte(CP_UTF8,0,name,-1,buf,sizeof(buf),NULL,NULL);
        if (bytes<=0 || sb_ext_span(sh,ext,buf,bytes-1,1,sh->flags&SB_NOCASEGLOB,hidden)!=bytes-1) continue;
        utf8=sb_strdup(buf);
      } else {
        if (hidden && *pattern!='.') continue;
        if (!recursive && !wmatch(pattern,quote,name,sh->flags&SB_NOCASEGLOB)) continue;
      }
      char *item=joined(dir,utf8?utf8:sb_utf8(name));
      if (!recursive || !more) slist_push(out,item);
      if (recursive && (fd.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY) &&
          !(fd.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT)) slist_push(&todo,item);
    } while (FindNextFileW(h,&fd));
    FindClose(h);
    if (sh->timed_out) break;
  }
}

int sb_glob_expand(Shell *sh,const char *pat,const unsigned char *mask,FieldList *out) {
  char *rooted=glob_rootify(pat), *work=rooted;
  size_t len=strlen(pat);
  ptrdiff_t shift=(ptrdiff_t)len-(ptrdiff_t)strlen(rooted);
  if (*work && work[1]==':' && (work[2]=='/' || !work[2])) work+=work[2]?3:2;
  else if (*work=='/') work++;
  SList cur={0};
  slist_push(&cur,sb_strndup(rooted,work-rooted));

  char *save=NULL;
  for (char *comp=strtok_s(work,"/",&save);comp;comp=strtok_s(NULL,"/",&save)) {
    wchar_t *w=sb_wide(comp);
    if (!w) return 0;
    size_t n=wcslen(w);
    unsigned char *q=sb_alloc(n+1);
    /* Lexer masks address UTF-8 bytes. Windows globs use UTF-16 code units. */
    ptrdiff_t offset=(comp-rooted)+shift;
    const unsigned char *p=(unsigned char *)comp;
    int wild=0;
    for (size_t j=0;j<n;j++) {
      ptrdiff_t k=offset+(p-(unsigned char *)comp);
      q[j]=mask && k>=0 && (size_t)k<len && mask[k]!=Q_NONE && mask[k]!=Q_EXP;
      if (!q[j] && wcschr(L"*?[",w[j])) wild=1;
      if (w[j]>=0xd800 && w[j]<=0xdbff && j+1<n) { q[j+1]=q[j]; j++; }
      if (*p) { p++; while ((*p&0xc0)==0x80) p++; }
    }
    SbExt *ext=NULL;
    if ((sh->flags&SB_EXTGLOB) && strchr(comp,'(')) {
      Sbuf b={0};
      for (size_t j=0;comp[j];j++) {
        ptrdiff_t k=offset+(ptrdiff_t)j;
        if (mask && k>=0 && (size_t)k<len && mask[k]!=Q_NONE && mask[k]!=Q_EXP &&
            strchr("*?@+!()|[]\\",comp[j])) sbuf_addc(&b,'\\');
        sbuf_addc(&b,comp[j]);
      }
      ext=sb_ext_compile(sbuf_take(&b),0);
      if (ext) wild=1;
    }
    int recursive=(sh->flags&SB_GLOBSTAR) && !strcmp(comp,"**") && !q[0] && !q[1];
    SList next={0};
    for (int i=0;i<cur.n && !sh->exit_requested;i++) {
      if (!wild) slist_push(&next,joined(cur.v[i],comp));
      else matches(sh,cur.v[i],w,q,recursive,save && *save,ext,&next);
    }
    cur=next;
  }
  int produced=0,dirs=len && pat[len-1]=='/';
  for (int i=0;i<cur.n;i++) {
    char *item=cur.v[i];
    if (!*item || (dirs ? !sb_dir_exists(item) : !sb_file_exists(item) && !sb_dir_exists(item))) continue;
    if (dirs) item=sb_strfmt("%s/",item);
    field_push(out,item,NULL,strlen(item),1);
    produced++;
  }
  if (produced>1) qsort(out->v+(out->n-produced),produced,sizeof(Field),field_cmp);
  return produced;
}
