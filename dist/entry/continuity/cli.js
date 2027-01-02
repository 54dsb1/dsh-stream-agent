import { activeNote, ProjectStore,                            } from './project-store.js';
import { TrackedFiles } from './tracked-files.js';

function memoryCommand(store              , action        , key                    , args          )         {
  if (action === 'list' && (!key || key === '--all') && !args.length)
    return store.notes().filter(n => key === '--all' || activeNote(n, Date.now()));
  if (action === 'prune' && !key) return store.pruneNotes();
  if (key && !args.length) {
    if (action === 'forget') return store.editNote(key);
    if (['pin', 'unpin', 'archive', 'restore'].includes(action)) return store.changeNote(key, action              );
  }
  if (action === 'set' && key) {
    let pinned = false;
    let ttlMs                    ;
    const words           = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ;
      if (arg === '--') { words.push(...args.slice(i + 1)); break; }
      if (arg === '--pin') pinned = true;
      else if (arg === '--ttl') {
        const match = /^([1-9]\d{0,7})([mhd])$/.exec(args[++i] ?? '');
        if (!match || ttlMs !== undefined) throw new Error('--ttl 只接受一个时长，可用 30m、12h 或 7d');
        ttlMs = Number(match[1]) * (match[2] === 'd' ? 86400000 : match[2] === 'h' ? 3600000 : 60000);
      } else if (arg.startsWith('--')) throw new Error('记忆选项无效，正文以 -- 开头时请在前面加 --');
      else words.push(arg);
    }
    return store.editNote(key, words.join(' '), { pinned, ttlMs });
  }
  throw new Error('memory [list [--all] | set <key> <text> [--pin] [--ttl 7d] | pin/unpin/archive/restore/forget <key> | prune]');
}

export function continuityCommand(state        , root        , args                   , json         )         {
  const [command, action = 'list', key, ...tail] = args;
  const print = (value         , text        ) => console.log(json ? JSON.stringify(value) : text);
  try {
    const store = new ProjectStore(state, root);
    if (command === 'memory') {
      const notes = memoryCommand(store, action, key, tail);
      print({ notes }, notes.map(n => {
        const status = n.archived ? 'archived' : !activeNote(n, Date.now()) ? 'expired' : n.pinned ? 'pinned' : 'auto';
        const until = n.expiresAt ? ' ' + new Date(n.expiresAt).toISOString() : '';
        return '[' + status + until + '] ' + n.key + ' = ' + n.value;
      }).join('\n') || '项目记忆为空');
      return 0;
    }
    if (action === 'list' && !key) {
      const { tasks, invalid } = store.list();
      const items = tasks.map(({ id, updated, turn, step, status, goal }) => ({ id, updated, turn, step, status, goal }));
      const lines = items.map(t => '@resume:' + t.id + '  ' + t.updated + '  ' + t.status + '  ' + t.goal.slice(0, 90));
      if (invalid) lines.push('跳过无法读取的检查点 ' + invalid);
      print({ tasks: items, invalid }, lines.join('\n') || '本项目没有检查点');
      return 0;
    }
    if (key && !tail.length && action === 'forget') {
      store.forget(key);
      print({ forgotten: key }, '已清除检查点 ' + key);
      return 0;
    }
    if (key && !tail.length && action === 'show') {
      const task = store.load(key);
      if (!task) throw new Error('本项目没有该检查点');
      const files = new TrackedFiles(root);
      files.restore(task.files);
      const changes = files.changes();
      const { id, updated, turn, step, status, goal, plan, steps } = task;
      const paths = task.files.map(f => f.path);
      print({ id, updated, turn, step, status, goal, plan, steps, paths, changes },
        ['@resume:' + id, updated + '  ' + status + '  turn ' + turn + '  step ' + step,
          goal, ...plan, ...steps, ...paths.map(p => '· ' + p), ...changes].join('\n'));
      return 0;
    }
    throw new Error('task [list | show <id> | forget <id>]');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(json ? JSON.stringify({ error: message }) : message);
    return 1;
  }
}
