/* Record input for read, mapfile and readarray. Never read past a record on
 * a non-seekable descriptor if another command might consume the next one. */
#include "sb.h"
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <errno.h>

typedef struct {
  HANDLE file;
  DWORD at, len, chunk;
  unsigned char data[16384];
  int disk, error;
} Reader;

typedef struct {
  int raw, trim, skip, count, origin, offset, exact;
  const char *array, *prompt;
  unsigned char delim;
  Reader input;
} Options;

static int next_byte(Reader *r) {
  if (r->at==r->len) {
    r->at=0;
    if (!ReadFile(r->file,r->data,r->chunk,&r->len,NULL)) {
      DWORD e=GetLastError();
      r->error=e!=ERROR_BROKEN_PIPE && e!=ERROR_HANDLE_EOF;
      return -1;
    }
    if (!r->len) return -1;
  }
  return r->data[r->at++];
}

static int finish_read(Reader *r,IO *io) {
  if (r->disk && r->at<r->len) {
    LARGE_INTEGER back;
    back.QuadPart=(LONGLONG)r->at-r->len;
    if (!SetFilePointerEx(r->file,back,NULL,FILE_CURRENT)) r->error=1;
  }
  if (r->error) io_ewrites(io,"read: descriptor I/O error\n");
  return r->error;
}

static int number(const char *arg,int *out) {
  if (!arg || !*arg || strspn(arg,"0123456789")!=strlen(arg)) return 0;
  errno=0;
  long n=strtol(arg,NULL,10);
  if (errno==ERANGE || n>INT_MAX) return 0;
  *out=(int)n;
  return 1;
}

static int parse_options(Shell *sh,char **argv,int argc,IO *io,Options *o,int map) {
  int i=1,fd=0;
  o->delim='\n';
  o->count=map ? 0 : -1;
  for (;i<argc && argv[i][0]=='-' && argv[i][1];i++) {
    if (!strcmp(argv[i],"--")) { i++; break; }
    for (const char *p=argv[i]+1;*p;p++) {
      if (!map && *p=='r') { o->raw=1; continue; }
      if (!map && *p=='s') continue;
      if (map && *p=='t') { o->trim=1; continue; }
      if (!strchr(map?"dunsO":"dunNap",*p)) return -1;
      const char *v=p[1]?p+1:(++i<argc?argv[i]:NULL);
      if (!v) return -1;
      if (*p=='d') o->delim=(unsigned char)*v;
      else if (*p=='p') o->prompt=v;
      else if (*p=='a') o->array=v;
      else if (*p=='u') { if (!number(v,&fd) || fd>15) return -1; }
      else if (*p=='s') { if (!number(v,&o->skip)) return -1; }
      else if (*p=='O') { if (!number(v,&o->offset)) return -1; o->origin=1; }
      else { if (!number(v,&o->count)) return -1; o->exact=*p=='N'; }
      break;
    }
  }
  if (map) o->array=i<argc?argv[i]:"MAPFILE";
  if (o->array && !sb_var_is_name(o->array,strlen(o->array))) return -1;
  if (!o->array) for (int k=i;k<argc;k++) if (!sb_var_is_name(argv[k],strlen(argv[k]))) return -1;
  Reader *r=&o->input;
  r->file=fd==0?io->in:fd==1?io->out:fd==2?io->err:sh->pfd[fd];
  if (!r->file && fd<3) r->file=GetStdHandle(fd==0?STD_INPUT_HANDLE:fd==1?STD_OUTPUT_HANDLE:STD_ERROR_HANDLE);
  if (!r->file || r->file==INVALID_HANDLE_VALUE) return -1;
  r->disk=GetFileType(r->file)==FILE_TYPE_DISK;
  r->chunk=r->disk || (map && !o->count) ? sizeof(r->data) : 1;
  return i;
}

static int reset_array(Shell *sh,const char *name,int keep,IO *io) {
  int flags=sb_attr_get(sh,name);
  if (flags&(VA_RDONLY|VA_ASSOC)) {
    io_eprintf(io,"read: %s: expected writable indexed array\n",name);
    return 1;
  }
  if (!keep) sb_var_unset(sh,name);
  sb_attr_set(sh,name,flags|VA_ARRAY,1);
  return 0;
}

int bi_mapfile(Shell *sh,char **argv,int argc,IO *io) {
  Options o={0};
  if (parse_options(sh,argv,argc,io,&o,1)<0 || o.offset>=1048576) {
    io_ewrites(io,"mapfile: invalid option, descriptor or array name\n");
    return 2;
  }
  o.array=(char *)sb_ref_target(sh,o.array,NULL);
  if (!o.array || reset_array(sh,o.array,o.origin,io)) return 1;
  Sbuf b={0};
  int c,idx=o.offset,status=0;
  while (!o.count || idx-o.offset<o.count) {
    b.len=0;
    while ((c=next_byte(&o.input))>=0 && c!=o.delim) {
      if (c) sbuf_addc(&b,(char)c);
    }
    if (c<0 && !b.len) break;
    if (o.skip) { o.skip--; continue; }
    if (idx>=1048576) { io_ewrites(io,"mapfile: array limit exceeded\n"); status=1; break; }
    if (c>=0 && !o.trim && c) sbuf_addc(&b,(char)c);
    if (b.p) b.p[b.len]=0;
    sb_array_set(sh,o.array,idx++,b.p?b.p:"");
  }
  free(b.p);
  return finish_read(&o.input,io) || status;
}

typedef struct {
  const char *text, *quoted, *ifs;
  size_t len, pos;
} Fields;

static int separator(Fields *f,size_t i) {
  if (i>=f->len || f->quoted[i] || !strchr(f->ifs,f->text[i])) return 0;
  return strchr(" \t\n",f->text[i]) ? 1 : 2;
}

static void skip_space(Fields *f) {
  while (separator(f,f->pos)==1) f->pos++;
}

static char *field(Fields *f,int last) {
  size_t start=f->pos;
  while (f->pos<f->len && !separator(f,f->pos)) f->pos++;
  size_t end=f->pos;
  skip_space(f);
  if (separator(f,f->pos)==2) { f->pos++; skip_space(f); }
  /* A single trailing delimiter does not add a field. If there are multiple
   * remaining fields, the last named variable gets the original separators. */
  if (last && f->pos<f->len) {
    end=f->len;
    while (end>start && separator(f,end-1)==1) end--;
  }
  return sb_strndup(f->text+start,end-start);
}

int bi_read(Shell *sh,char **argv,int argc,IO *io) {
  Options o={0};
  int i=parse_options(sh,argv,argc,io,&o,0);
  if (i<0) { io_ewrites(io,"read: invalid option, descriptor or name\n"); return 2; }
  if (o.prompt && sh->interactive) io_ewrites(io,o.prompt);
  Sbuf b={0},q={0};
  int status=1,escaped=0,chars=0;
  for (;;) {
    int c;
    if (o.count>=0 && chars>=o.count) {
      /* Complete the UTF-8 code point without consuming the next byte. */
      status=0;
      break;
    }
    c=next_byte(&o.input);
    if (c<0) break;
    if (!escaped && !o.exact && c==o.delim) {
      if (c=='\n' && b.len && b.p[b.len-1]=='\r') {
        int continuation=q.p[b.len-1];
        b.p[--b.len]=0;
        q.len--;
        if (continuation) { chars--; continue; }
      }
      status=0;
      break;
    }
    if (!c) continue;
    if (!escaped && !o.raw && c=='\\') { escaped=1; continue; }
    if (escaped && c=='\n') { escaped=0; continue; }
    sbuf_addc(&b,(char)c);
    sbuf_addc(&q,(char)escaped);
    escaped=0;
    chars++;
    if (o.count>0 && c>=0xc2 && c<=0xf4) {
      int extra=c<0xe0?1:c<0xf0?2:3;
      while (extra--) {
        int next=next_byte(&o.input);
        if (next<0) break;
        if ((next&0xc0)!=0x80) { o.input.at--; break; }
        sbuf_addc(&b,(char)next);
        sbuf_addc(&q,0);
      }
    }
  }
  if (finish_read(&o.input,io)) status=1;
  const char *ifs=sb_var_get(sh,"IFS");
  Fields f={b.p?b.p:"",q.p,o.exact?"":ifs?ifs:" \t\n",b.len,0};
  skip_space(&f);
  if (o.array) {
    o.array=(char *)sb_ref_target(sh,o.array,NULL);
    if (!o.array || reset_array(sh,o.array,0,io)) { free(b.p); free(q.p); return 1; }
    for (int k=0;f.pos<f.len && !sh->exit_requested;k++) sb_array_set(sh,o.array,k,field(&f,0));
  } else if (i==argc) status|=sb_assign(sh,"REPLY",f.text,-1);
  else for (;i<argc;i++) status|=sb_assign(sh,argv[i],field(&f,i==argc-1),-1);
  free(b.p); free(q.p);
  return status;
}
