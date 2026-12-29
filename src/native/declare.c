/* Declaration builtins share the same variable attributes and scope rules.
 * Detach the outer bindings instead of copying every element of a large map. */
#include "sb.h"
#include <stdlib.h>
#include <string.h>

struct LocalSave {
  char *name;
  int depth, flags;
  Var scalar;
  SbArray array;
  SbAssoc map;
};

int sb_locals_mark(Shell *sh) { return sh->nlocals; }

static void localize(Shell *sh, const char *name) {
  for (int i=sh->nlocals-1; i>=0 && sh->locals[i].depth==sh->func_depth; i--)
    if (!strcmp(sh->locals[i].name,name)) return;
  if (sh->nlocals==sh->lcap) {
    sh->lcap=sh->lcap ? sh->lcap*2 : 8;
    LocalSave *next=sb_alloc(sizeof(*next)*sh->lcap);
    if (sh->nlocals) memcpy(next,sh->locals,sizeof(*next)*sh->nlocals);
    sh->locals=next;
  }
  LocalSave *slot=&sh->locals[sh->nlocals++];
  *slot=(LocalSave){.name=sb_strdup(name),.depth=sh->func_depth,.flags=sb_attr_get(sh,name)};
  for (int i=0;i<sh->nvars;i++) if (!strcmp(sh->vars[i].name,name)) {
    slot->scalar=sh->vars[i];
    sh->vars[i]=sh->vars[--sh->nvars];
    break;
  }
  for (int i=0;i<sh->narrays;i++) if (!strcmp(sh->arrays[i].name,name)) {
    slot->array=sh->arrays[i];
    sh->arrays[i]=sh->arrays[--sh->narrays];
    break;
  }
  for (int i=0;i<sh->nassoc;i++) if (!strcmp(sh->assocs[i].name,name)) {
    slot->map=sh->assocs[i];
    sh->assocs[i]=sh->assocs[--sh->nassoc];
    break;
  }
  sb_attr_set(sh,name,slot->flags,0);
}

void sb_locals_restore(Shell *sh,int mark) {
  while (sh->nlocals>mark) {
    LocalSave *slot=&sh->locals[--sh->nlocals];
    sb_var_unset(sh,slot->name);
    /* Reinsert through the table growth helpers. A nested call can add
     * unrelated globals while this binding is detached. */
    if (slot->scalar.name) {
      sb_var_set(sh,slot->name,slot->scalar.value,slot->scalar.exported);
      free(slot->scalar.name);
      free(slot->scalar.value);
    }
    if (slot->array.name) {
      sb_array_set(sh,slot->name,0,"");
      sb_array_clear(sh,slot->name);
      sh->arrays[sh->narrays-1]=slot->array;
    }
    if (slot->map.name) {
      sb_assoc_set(sh,slot->name,"0","");
      sb_assoc_unset(sh,slot->name,NULL);
      sh->assocs[sh->nassoc-1]=slot->map;
    }
    sb_attr_set(sh,slot->name,slot->flags,1);
  }
}

typedef struct { int set, clear, local, print, funcs; } Decl;

static int options(Shell *sh, char **argv, int argc, Decl *d, IO *io) {
  const char *cmd=argv[0];
  if (!strcmp(cmd,"export")) d->set=VA_EXPORT;
  else if (!strcmp(cmd,"readonly")) d->set=VA_RDONLY;
  else d->local=sh->func_depth>0;
  if (!strcmp(cmd,"local") && !d->local) {
    io_ewrites(io,"local: can only be used in a function\n");
    return -1;
  }
  int i=1;
  for (;i<argc;i++) {
    const char *arg=argv[i];
    if (!strcmp(arg,"--")) { i++; break; }
    if ((*arg!='-' && *arg!='+') || !arg[1]) break;
    for (const char *p=arg+1;*p;p++) {
      int flag=0, on=*arg=='-';
      switch (*p) {
        case 'p': d->print=1; continue;
        case 'f': case 'F': d->funcs=1; continue;
        case 'g': d->local=0; continue;
        case 'r': flag=VA_RDONLY; break;
        case 'i': flag=VA_INT; break;
        case 'x': flag=VA_EXPORT; break;
        case 'n':
          if (!strcmp(cmd,"export")) { flag=VA_EXPORT; on=0; }
          else if (strcmp(cmd,"readonly")) flag=VA_NAMEREF;
          break;
        case 'l': flag=VA_LOWER; break;
        case 'u': flag=VA_UPPER; break;
        case 'a': flag=VA_ARRAY; break;
        case 'A': flag=VA_ASSOC; break;
      }
      if (!flag) { io_eprintf(io,"%s: unsupported option %c%c\n",cmd,*arg,*p); return -2; }
      if (on) {
        d->set|=flag;
        d->clear&=~flag;
        int other=flag==VA_LOWER ? VA_UPPER : flag==VA_UPPER ? VA_LOWER : 0;
        d->clear|=other;
        d->set&=~other;
      } else {
        d->clear|=flag;
        d->set&=~flag;
      }
    }
  }
  return i;
}

static int prepare(Shell *sh,const char *name,Decl d,int writes,IO *io) {
  if (!sb_var_is_name(name,strlen(name))) {
    io_eprintf(io,"declare: %s: invalid identifier\n",name);
    return 1;
  }
  int prev=sb_attr_get(sh,name);
  if ((prev&VA_RDONLY) && (writes || d.clear&VA_RDONLY || d.local)) {
    io_eprintf(io,"declare: %s: readonly variable\n",name);
    return 1;
  }
  if (d.local) localize(sh,name);
  prev=sb_attr_get(sh,name);
  int types=VA_ARRAY|VA_ASSOC;
  if ((((prev|d.set)&~d.clear)&VA_NAMEREF) && ((prev|d.set)&types)) {
    io_eprintf(io,"declare: %s: reference cannot be an array\n",name);
    return 1;
  }
  if (((prev|d.set)&types)==types || (prev&d.clear&types)) {
    io_eprintf(io,"declare: %s: cannot convert array type\n",name);
    return 1;
  }
  sb_attr_set(sh,name,d.clear,0);
  sb_attr_set(sh,name,d.set&~VA_RDONLY,1);
  if ((d.set|d.clear)&VA_EXPORT) sb_var_export(sh,name,!!(d.set&VA_EXPORT));
  return 0;
}

static void quoted(IO *io,const char *value) {
  Sbuf b={0};
  sbuf_addc(&b,'"');
  for (;*value;value++) {
    if (strchr("\"\\$`",*value)) sbuf_addc(&b,'\\');
    sbuf_addc(&b,*value);
  }
  sbuf_addc(&b,'"');
  io_writes(io,b.p);
  free(b.p);
}

static int print_one(Shell *sh,const char *name,IO *io) {
  int flags=sb_attr_get(sh,name);
  const char *val=flags&VA_NAMEREF ? sb_ref_raw(sh,name) : sb_var_get(sh,name);
  if (!flags && !val) { io_eprintf(io,"declare: %s: not found\n",name); return 1; }
  const char *opts=sb_declare_flags(sh,name,1);
  io_printf(io,"declare %s %s",*opts ? opts : "--",name);
  if (flags&(VA_ARRAY|VA_ASSOC)) {
    int assoc=!!(flags&VA_ASSOC), n=sb_array_len(sh,name), sep=0;
    io_writes(io,"=(");
    for (int k=0;k<n;k++) {
      const char *v=assoc?sb_assoc_value(sh,name,k):sb_array_get(sh,name,k);
      if (!v) continue;
      if (sep++) io_writes(io," ");
      if (assoc) io_printf(io,"[%s]=",sb_assoc_key(sh,name,k));
      else io_printf(io,"[%d]=",k);
      quoted(io,v);
    }
    io_writes(io,")");
  } else if (val) { io_writes(io,"="); quoted(io,val); }
  io_writes(io,"\n");
  return 0;
}

int bi_declare(Shell *sh,char **argv,int argc,IO *io) {
  Decl d={0};
  int i=options(sh,argv,argc,&d,io), rc=0;
  if (i<0) return -i;
  if (d.funcs) {
    for (int k=0;k<sh->nfuncs;k++) io_printf(io,"%s\n",sh->funcs[k].name);
    return 0;
  }
  if (i==argc) {
    for (int k=0;k<sh->nvars;k++) {
      Var *v=&sh->vars[k];
      int flags=sb_attr_get(sh,v->name)|(v->exported ? VA_EXPORT : 0);
      if ((flags&d.set)==d.set) print_one(sh,v->name,io);
    }
    for (int k=0;k<sh->nattrs;k++) {
      SbAttr *a=&sh->attrs[k];
      if ((a->flags&d.set)==d.set && (a->flags&(VA_ARRAY|VA_ASSOC) || !sb_var_get(sh,a->name)))
        print_one(sh,a->name,io);
    }
    return 0;
  }
  for (;i<argc;i++) {
    char *arg=argv[i], *eq=strchr(arg,'=');
    if (d.print) { rc|=print_one(sh,arg,io); continue; }
    int append=eq && eq>arg && eq[-1]=='+';
    size_t len=eq ? (size_t)(eq-arg-append) : strlen(arg);
    const char *open=memchr(arg,'[',len);
    char *name=sb_strndup(arg,open?(size_t)(open-arg):len);
    if (open && (arg[len-1]!=']' || open+2>=arg+len)) { rc=1; continue; }
    /* -n and +n operate on the binding. Other attribute declarations
     * normally act on the target, except when introducing a local shadow. */
    if (d.set&VA_NAMEREF) {
      const char *target=eq?eq+1:(d.local?NULL:sb_ref_raw(sh,name));
      if (open || append || (target && (!sb_ref_valid(target) || !strcmp(target,name)))) {
        io_eprintf(io,"%s: %s: invalid name reference\n",argv[0],arg);
        rc=1;
        continue;
      }
    } else if (!d.local && !(d.clear&VA_NAMEREF)) {
      const char *sub=NULL;
      const char *to=sb_ref_target(sh,name,&sub);
      if (!to) { rc=1; continue; }
      if (!sub) name=(char *)to;
    }
    if (prepare(sh,name,d,eq!=NULL,io)) { rc=1; continue; }
    if ((d.set&VA_NAMEREF) && eq) {
      sb_var_set(sh,name,eq+1,!!(d.set&VA_EXPORT));
    } else if (eq) {
      if (open) rc|=sb_assign_elem(sh,name,sb_strndup(open+1,arg+len-open-2),eq+1,append);
      else {
        const char *value=eq+1;
        if (append) value=sb_append_value(sh,name,sb_var_get(sh,name),value);
        rc|=sb_assign(sh,name,value,-1);
      }
    }
    if (d.set&VA_RDONLY) sb_attr_set(sh,name,VA_RDONLY,1);
  }
  return rc;
}

int bi_unset(Shell *sh,char **argv,int argc,IO *io) {
  int i=1, funcs=0, binding=0, rc=0;
  while (i<argc && argv[i][0]=='-' && argv[i][1] && strcmp(argv[i],"--")) {
    for (const char *p=argv[i++]+1; *p; p++) {
      if (*p=='f') funcs=1;
      else if (*p=='n') binding=1;
      else if (*p!='v') return 2;
    }
  }
  if (i<argc && !strcmp(argv[i],"--")) i++;
  for (;i<argc;i++) {
    if (funcs) {
      for (int k=0;k<sh->nfuncs;k++) if (!strcmp(sh->funcs[k].name,argv[i])) {
        sh->funcs[k]=sh->funcs[--sh->nfuncs];
        break;
      }
      continue;
    }
    const char *open=strchr(argv[i],'[');
    char *name=open?sb_strndup(argv[i],open-argv[i]):argv[i];
    const char *key=NULL;
    if (binding) {
      if (!(sb_attr_get(sh,name)&VA_NAMEREF)) continue;
    } else {
      name=(char *)sb_ref_target(sh,name,&key);
      if (!name || (open && key)) { rc=1; continue; }
    }
    if (sb_attr_get(sh,name)&VA_RDONLY) {
      io_eprintf(io,"unset: %s: readonly variable\n",name);
      rc=1;
    } else if (key) sb_elem_unset(sh,name,sb_ref_key(sh,name,key));
    else if (!open) sb_var_unset(sh,name);
    else {
      size_t len=strlen(open);
      if (len<3 || open[len-1]!=']' || !sb_var_is_name(name,strlen(name))) {
        io_eprintf(io,"unset: invalid subscript: %s\n",argv[i]);
        rc=1;
      } else sb_elem_unset(sh,name,sb_strndup(open+1,len-2));
    }
  }
  return rc;
}

/* Expand before clearing the previous array, so a=("${a[@]}" more) works.
 * A syntactic [key]= prefix is distinct from a quoted literal or expanded text. */
int sb_declare_array(Shell *sh,Node *n,IO *io) {
  char *name=n->u.arr.name;
  Decl d={0};
  sh->cmdsub_status=0;
  int count=n->u.arr.nprefix;
  if (count) {
    char **args=sb_alloc(sizeof(char *)*count);
    for (int i=0;i<count;i++) args[i]=sb_expand_plain(sh,n->u.arr.prefix[i]);
    int start=options(sh,args,count,&d,io);
    if (start!=count || d.print || d.funcs) return 2;
  }
  if (d.set&VA_NAMEREF) { io_ewrites(io,"declare: reference cannot be an array\n"); return 1; }
  if (!d.local) name=(char *)sb_ref_target(sh,name,NULL);
  if (!name || prepare(sh,name,d,1,io)) return 1;
  int assoc=sb_assoc_p(sh,name);
  int flags=sb_attr_get(sh,name)|(assoc ? VA_ASSOC : VA_ARRAY);
  FieldList items;
  fields_init(&items);
  char **keys=sb_alloc(sizeof(char *)*(size_t)(n->u.arr.nwords+1));
  int keyed=0;
  for (int i=0;i<n->u.arr.nwords;i++) {
    Word *w=n->u.arr.words[i];
    size_t j=1;
    if (w->s[0]=='[' && !w->q[0])
      while (j<w->len && (w->s[j]!=']' || w->q[j])) j++;
    if (j>1 && j+1<w->len && w->s[j+1]=='=' && !w->q[j+1]) {
      Word key={w->s+1,w->q+1,j-1,1}, value={w->s+j+2,w->q+j+2,w->len-j-2,1};
      keys[i]=sb_expand_assign(sh,&key);
      if (!*keys[i]) { io_ewrites(io,"declare: empty array key\n"); return 1; }
      keyed++;
      char *s=sb_expand_assign(sh,&value);
      field_push(&items,s,NULL,strlen(s),1);
    } else if (assoc) {
      char *s=sb_expand_assign(sh,w);
      field_push(&items,s,NULL,strlen(s),1);
    } else sb_expand_word(sh,w,&items);
  }
  if (sh->exit_requested) return sh->exit_code;
  if (keyed && ((assoc && keyed!=items.n) || items.n!=n->u.arr.nwords)) {
    io_ewrites(io,"declare: ambiguous array initialization\n");
    return 1;
  }
  if (!n->u.arr.append) sb_var_unset(sh,name);
  sb_attr_set(sh,name,flags,1);
  int idx=sb_array_len(sh,name), rc=0;
  for (int k=0;k<items.n;k++) {
    if (assoc) {
      const char *key=keyed?keys[k]:items.v[k].v;
      if (!keyed) k++;
      rc|=sb_assoc_set(sh,name,key,k<items.n?items.v[k].v:"");
    } else {
      if (keyed && keys[k]) {
        char *v=sb_eval_arith_text(sh,keys[k]);
        if (!v) return 1;
        idx=(int)strtol(v,NULL,10);
        if (idx<0) idx+=sb_array_len(sh,name);
      }
      sb_array_set(sh,name,idx++,items.v[k].v);
    }
  }
  if (d.set&VA_RDONLY) sb_attr_set(sh,name,VA_RDONLY,1);
  /* A declaration builtin supplies its own status. A bare assignment uses
   * the last command substitution, like exec_simple. */
  return rc || count ? rc : sh->cmdsub_status;
}
