#include "tools.h"
#include <string.h>
#include <stdio.h>
#include <errno.h>
#include <stdlib.h>
#include <wchar.h>

/* ------------------------------------------------------------------ sed */

/* sed: validate and compile every command before opening files for editing. */
typedef struct { int kind; long num; SbRegex *re; } SedAddr;
typedef struct {
  SedAddr from,to;
  char op;
  SbRegex *pattern;
  char *rep;
  int global, print, active, negate;
} SedCmd;

static char *sed_part(const char **cursor, char delim, int replacement) {
  const char *p=*cursor;
  Sbuf out; sbuf_init(&out);
  while (*p && *p!=delim) {
    if (*p=='\\' && p[1]) {
      if (p[1]==delim && !(replacement && delim=='&')) p++;
      else {
        if (replacement && p[1]>='1' && p[1]<='9') { free(out.p); return NULL; }
        sbuf_addc(&out,*p++);
      }
    }
    sbuf_addc(&out,*p++);
  }
  if (!*p) { free(out.p); return NULL; }
  *cursor=p+1;
  return sbuf_take(&out);
}

static int sed_addr(const char **cursor,SedAddr *a,int extended) {
  const char *p=*cursor;
  while (*p==' ' || *p=='\t') p++;
  if (*p>='0' && *p<='9') {
    char *end;
    a->kind=1; a->num=strtol(p,&end,10); p=end;
    if (!a->num) return 0;
  } else if (*p=='$') { a->kind=2; p++; }
  else if (*p=='/') {
    p++;
    char *pat=sed_part(&p,'/',0);
    if (!pat || !*pat || !(a->re=sb_regex_compile(extended ? pat : bre_to_ere(pat),0))) return 0;
    a->kind=3;
  }
  *cursor=p; return 1;
}

/* i/a/c consume the rest of the physical line, including semicolons.
 * A backslash followed by a newline continues the text on the next line. */
static char *sed_text(const char **cursor) {
  const char *p=*cursor;
  while (*p==' ' || *p=='\t') p++;
  if (!*p || *p=='\n') return NULL;
  if (*p=='\\') {
    p++;
    if (*p=='\n') p++;
  }
  Sbuf b={0};
  while (*p && *p!='\n') {
    if (*p=='\\' && p[1]) {
      p++;
      sbuf_addc(&b,*p=='n' ? '\n' : *p=='t' ? '\t' : *p=='r' ? '\r' : *p);
    } else sbuf_addc(&b,*p);
    p++;
  }
  *cursor=p;
  return sbuf_take(&b);
}

static int sed_compile(const char *p,SedCmd *cmds,int *count,int *last,int extended) {
  while (*p) {
    if (strchr(" ;\t\n\r",*p)) { p++; continue; }
    if (*count>=32) return 0;
    SedCmd *c=cmds+(*count)++;
    if (!sed_addr(&p,&c->from,extended)) return 0;
    if (*p==',') {
      p++;
      if (!c->from.kind || !sed_addr(&p,&c->to,extended) || !c->to.kind) return 0;
    }
    if (c->from.kind==2 || c->to.kind==2) *last=1;
    while (*p==' ' || *p=='\t') p++;
    if (*p=='!') {
      c->negate=1;
      p++;
      while (*p==' ' || *p=='\t') p++;
    }
    if (!*p) return 0;
    c->op=*p++;
    if (strchr("iac",c->op)) {
      c->rep=sed_text(&p);
      if (!c->rep) return 0;
    } else if (c->op=='s') {
      if (!*p || *p=='\\' || *p=='\n') return 0;
      char d=*p++;
      char *pat=sed_part(&p,d,0);
      c->rep=sed_part(&p,d,1);
      if (!pat || !*pat || !c->rep) return 0;
      int icase=0;
      while (*p=='g' || *p=='p' || *p=='i' || *p=='I') {
        if (*p=='g') c->global=1;
        else if (*p=='p') c->print=1;
        else icase=1;
        p++;
      }
      c->pattern=sb_regex_compile(extended ? pat : bre_to_ere(pat),icase);
      if (!c->pattern) return 0;
    } else if (!strchr("dpq=",c->op)) return 0;
    while (*p==' ' || *p=='\t' || *p=='\r') p++;
    if (*p && *p!=';' && *p!='\n') return 0;
  }
  return 1;
}

static int sed_hit(SedAddr *a, const char *s,long number,int last) {
  if (!a->kind) return 1;
  if (a->kind==1) return number==a->num;
  if (a->kind==2) return last;
  return sb_regex_find(a->re,s,0,0,0,NULL,NULL);
}

static int sed_change(SedCmd *c,Sbuf *line,Sbuf *out) {
  const char *s=line->p ? line->p : "";
  size_t pos=0,so,eo;
  int had=0,after_nonempty=0;
  out->len=0;
  if (out->p) out->p[0]=0;
  while (sb_regex_find(c->pattern,s,pos,0,0,&so,&eo)) {
    sbuf_add(out,s+pos,so-pos);
    if (!(after_nonempty && so==pos && eo==so)) {
      for (const char *r=c->rep;*r;r++) {
        if (*r=='&') sbuf_add(out,s+so,eo-so);
        else if (*r=='\\' && r[1]) {
          r++;
          sbuf_addc(out,*r=='n'?'\n':*r=='t'?'\t':*r);
        } else sbuf_addc(out,*r);
      }
      had=1;
    }
    pos=eo; after_nonempty=so!=eo;
    if (!c->global) break;
    if (so==eo) {
      if (!s[pos]) break;
      do { sbuf_addc(out,s[pos++]); } while (((unsigned char)s[pos]&0xc0)==0x80);
    }
  }
  if (had) {
    sbuf_adds(out,s+pos);
    Sbuf temp=*line; *line=*out; *out=temp;
  }
  return had;
}

/* Never truncate a target before a complete replacement is available. */
static int sed_commit(const char *path,Sbuf *data) {
  wchar_t target[MAX_PATH*4];
  if (!sb_expand_path(path,target,MAX_PATH*4)) return 0;
  DWORD attr=GetFileAttributesW(target);
  if (attr==INVALID_FILE_ATTRIBUTES || (attr&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_READONLY))) return 0;
  if (wcslen(target)+36>=MAX_PATH*4) return 0;
  wchar_t *temp=sb_wappend(target,sb_wide(sb_strfmt(".sb-%lu-%lu.tmp",GetCurrentProcessId(),GetTickCount())));
  HANDLE h=CreateFileW(temp,GENERIC_WRITE,0,NULL,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,NULL);
  if (h==INVALID_HANDLE_VALUE) return 0;
  DWORD wrote=0;
  int ok=data->len<=MAXDWORD && WriteFile(h,data->p?data->p:"",(DWORD)data->len,&wrote,NULL) && wrote==data->len;
  if (!CloseHandle(h)) ok=0;
  if (ok && ReplaceFileW(target,temp,NULL,0,NULL,NULL)) return 1;
  DeleteFileW(temp);
  return 0;
}

typedef struct {
  LR reader;
  const char **files;
  int count, index, open, error;
  IO *io;
} SedInput;

static int sed_next(SedInput *in,Sbuf *line,int *newline) {
  for (;;) {
    if (!in->open) {
      if (in->index==in->count) return 0;
      const char *file=in->files[in->index++];
      if (!lr_open(&in->reader,file,in->io)) {
        need_file(in->io,"sed",file);
        in->error=1;
        continue;
      }
      in->open=1;
    }
    if (lr_line(&in->reader,line)) { *newline=in->reader.newline; return 1; }
    lr_close(&in->reader);
    in->open=0;
    if (in->reader.error) {
      io_ewrites(in->io,"sed: input read error\n");
      in->error=1;
    }
  }
}

static void sed_print(Sbuf *out, const char *text, size_t len, int newline) {
  if (out->len && out->p[out->len-1]!='\n') sbuf_addc(out,'\n');
  if (len) sbuf_add(out,text,len);
  if (newline==2) sbuf_addc(out,'\r');
  if (newline) sbuf_addc(out,'\n');
}

static int sed_selected(SedCmd *c,const char *s,long num,int last) {
  int start=!c->active;
  int selected=!start || sed_hit(&c->from,s,num,last);
  if (selected && c->to.kind) {
    c->active=c->to.kind==1 ? num<c->to.num :
      (start && c->to.kind==3) || !sed_hit(&c->to,s,num,last);
  }
  return selected!=c->negate;
}

/* One address space across input files, except when -s or -i was specified. */
static int sed_stream(IO *io,const char **files,int count,SedCmd *cmds,int ncmd,
                      int quiet,int last,int inplace,int *quit) {
  SedInput in={.files=files,.count=count,.io=io};
  Sbuf line={0},look={0},tmp={0},out={0},append={0};
  for (int ci=0;ci<ncmd;ci++) cmds[ci].active=0;
  int newline=0,nextnl=0,have=sed_next(&in,&line,&newline);
  for (long num=1;have;num++) {
    int deleted=0,more=last && sed_next(&in,&look,&nextnl);
    if (line.len && memchr(line.p,0,line.len)) {
      io_ewrites(io,"sed: invalid text\n");
      in.error=1;
      break;
    }
    append.len=0;
    for (int ci=0;ci<ncmd;ci++) {
      SedCmd *c=&cmds[ci];
      const char *s=line.p?line.p:"";
      if (!sed_selected(c,s,num,!more)) continue;
      if (c->op=='d') { deleted=1; break; }
      if (c->op=='q') { *quit=1; break; }
      if (c->op=='=') {
        if (out.len && out.p[out.len-1]!='\n') sbuf_addc(&out,'\n');
        sbuf_addf(&out,"%ld\n",num);
      } else if (c->op=='a') {
        sbuf_adds(&append,c->rep);
        sbuf_addc(&append,'\n');
      } else if (c->op=='i' || c->op=='c') {
        if (c->op=='i' || !c->active) sed_print(&out,c->rep,strlen(c->rep),1);
        if (c->op=='c') { deleted=1; break; }
      } else if (c->op=='p' || (sed_change(c,&line,&tmp) && c->print)) {
        sed_print(&out,line.p,line.len,newline);
      }
    }
    if (!quiet && !deleted) sed_print(&out,line.p,line.len,newline);
    if (append.len) sed_print(&out,append.p,append.len,0);
    if (!inplace && out.len>=65536 && out.p[out.len-1]=='\n') flush_lines(io,&out);
    if (*quit) break;
    if (last) { Sbuf swap=line;line=look;look=swap;have=more;newline=nextnl; }
    else have=sed_next(&in,&line,&newline);
  }
  if (in.open) lr_close(&in.reader);
  if (!inplace) { if (out.len) io_write(io,out.p,out.len); }
  else if (!in.error && !sed_commit(files[0],&out)) {
    io_eprintf(io,"sed: %s: cannot replace file\n",files[0]);
    in.error=1;
  }
  free(line.p); free(look.p); free(tmp.p); free(out.p); free(append.p);
  return in.error ? 2 : 0;
}

int u_sed(Shell *sh,char **argv,int argc,IO *io) {
  (void)sh;
  SedCmd cmds[32]={0};
  const char *files[64], *scripts[32];
  int quiet=0,inplace=0,nfiles=0,ncmd=0,last=0,options=1,ns=0,extended=0,separate=0;
  for (int i=1;i<argc;i++) {
    const char *a=argv[i];
    if (options && !strcmp(a,"--")) { options=0; continue; }
    if (options && a[0]=='-' && a[1]) {
      /* A suffix on -i requests a backup. Never silently omit it. */
      for (const char *p=a+1;*p;p++) {
        if (*p=='n') quiet=1;
        else if (*p=='s') separate=1;
        else if (*p=='i' && !p[1]) separate=inplace=1;
        else if (*p=='E' || *p=='r') extended=1;
        else if (*p=='e') {
          if (ns==32 || (!p[1] && i+1>=argc)) goto invalid;
          scripts[ns++]=p[1]?p+1:argv[++i];
          break;
        } else goto invalid;
      }
    } else if (ns) {
      if (nfiles>=64) goto invalid;
      files[nfiles++]=a;
    } else scripts[ns++]=a;
  }
  for (int i=0;i<ns;i++) if (!sed_compile(scripts[i],cmds,&ncmd,&last,extended)) goto invalid;
  if (!ncmd || (inplace && !nfiles)) goto invalid;
  if (!nfiles) files[nfiles++]="-";
  if (inplace) for (int i=0;i<nfiles;i++) if (!strcmp(files[i],"-")) goto invalid;
  int rc=0,quit=0;
  if (!separate) return sed_stream(io,files,nfiles,cmds,ncmd,quiet,last,0,&quit);
  for (int i=0;i<nfiles && !quit;i++)
    rc|=sed_stream(io,files+i,1,cmds,ncmd,quiet,last,inplace,&quit);
  return rc;
invalid:
  io_ewrites(io,"sed: invalid or unsupported script, option or input\n");
  return 2;
}
