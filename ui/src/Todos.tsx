import { useEffect, useState } from "react";
import { ArrowRightCircle, Plus, Trash2 } from "lucide-react";
import { api, Todo } from "./api";

export function Todos({ onPromoted }: { onPromoted: () => void }) {
  const [items, setItems] = useState<Todo[]>([]);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState("");

  const reload = async () => setItems(await api.listTodos());
  useEffect(() => {
    reload().catch((e) => setMsg(String(e)));
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMsg("");
      await reload();
    } catch (e) {
      setMsg(String(e));
    }
  };

  const add = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!text.trim()) return;
    const t = text;
    setText("");
    run(() => api.addTodo(t));
  };

  return (
    <section className="todos">
      <form className="toolbar" onSubmit={add}>
        <input
          className="grow"
          placeholder="New todo…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="icon" title="Add">
          <Plus size={15} />
        </button>
      </form>
      {msg && <p className="msg">{msg}</p>}
      {items.length === 0 && <p className="hint">Nothing here.</p>}
      <ul className="todo-list">
        {items.map((t) => (
          <li key={t.id} className={t.done ? "done" : ""}>
            <input
              type="checkbox"
              checked={t.done}
              onChange={(e) => run(() => api.setTodoDone(t.id, e.target.checked))}
            />
            <span className="grow">{t.title}</span>
            <button
              className="icon"
              title="Make a local task"
              onClick={() =>
                run(async () => {
                  await api.promoteTodo(t.id);
                  onPromoted();
                })
              }
            >
              <ArrowRightCircle size={15} />
            </button>
            <button className="icon" title="Delete" onClick={() => run(() => api.deleteTodo(t.id))}>
              <Trash2 size={15} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
