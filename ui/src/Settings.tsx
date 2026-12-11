import { useEffect, useState } from "react";
import { Plug, X } from "lucide-react";
import { api, Config, getConnection, isTauri, openExternal, setConnection, setTimezone } from "./api";
import { Member, parseMembers, PersonPicker, serializeMembers } from "./people";
import { parseAzureUrl } from "./azureUrl";

function Downloads() {
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    fetch("/downloads.json", { headers: { Authorization: `Bearer ${getConnection()?.token ?? ""}` } })
      .then((r) => (r.ok ? r.json() : []))
      .then(setFiles)
      .catch(() => {});
  }, []);
  if (isTauri || files.length === 0) return null;
  return (
    <>
      <h3>Desktop app (tray)</h3>
      <p className="hint">Download, make it executable (AppImage) and run it; enter this server URL and your token.</p>
      <ul>
        {files.map((f) => (
          <li key={f}>
            <a
              href={`/downloads/${encodeURIComponent(f)}`}
              onClick={async (e) => {
                e.preventDefault();
                const r = await fetch(`/downloads/${encodeURIComponent(f)}`, {
                  headers: { Authorization: `Bearer ${getConnection()?.token ?? ""}` },
                });
                if (!r.ok) return;
                const a = document.createElement("a");
                a.href = URL.createObjectURL(await r.blob());
                a.download = f;
                a.click();
                URL.revokeObjectURL(a.href);
              }}
            >
              {f}
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

export function Settings() {
  const [cfg, setCfg] = useState<Config>({ org: "", project: "", has_pat: false, closed_days: 7, team_epic: "DevOps", team_members: "", has_ics: false, timezone: "" });
  const [candidates, setCandidates] = useState<Member[]>([]);
  const team = parseMembers(cfg.team_members);
  const [pat, setPat] = useState("");
  const [ics, setIcs] = useState("");
  const [link, setLink] = useState("");
  const [msg, setMsg] = useState("");
  const [tests, setTests] = useState<Record<string, { ok: boolean; text: string } | "busy">>({});
  const test = async (key: string, fn: () => Promise<string>) => {
    setTests((t) => ({ ...t, [key]: "busy" }));
    try {
      const text = await fn();
      setTests((t) => ({ ...t, [key]: { ok: true, text } }));
    } catch (e) {
      setTests((t) => ({ ...t, [key]: { ok: false, text: String(e) } }));
    }
  };
  const result = (key: string) => {
    const r = tests[key];
    if (!r) return null;
    if (r === "busy") return <span className="spinner" />;
    return <span className={r.ok ? "test-ok" : "test-ko"}>{r.text}</span>;
  };
  useEffect(() => {
    api.getConfig().then(setCfg);
    // Suggestions for the team picker; silently empty when Azure is not configured yet.
    api.teamItems().then((d) => setCandidates(d.people)).catch(() => {});
  }, []);

  const onLink = (v: string) => {
    setLink(v);
    const ref = parseAzureUrl(v);
    if (ref) {
      setCfg((c) => ({ ...c, ...ref }));
      setMsg(`Detected organization "${ref.org}" and project "${ref.project}"`);
    } else {
      setMsg(v.trim() ? "Not an Azure DevOps URL" : "");
    }
  };

  return (
    <section className="settings">
      <h3>1. Paste any Azure DevOps link</h3>
      <p className="hint">
        Open a ticket or board in your browser and copy the address, e.g.
        <br />
        <code>https://dev.azure.com/my-org/My%20Project/_workitems/edit/1234</code>
      </p>
      <input
        className="wide"
        value={link}
        placeholder="https://dev.azure.com/…"
        onChange={(e) => onLink(e.target.value)}
      />

      <h3>2. Organization &amp; project</h3>
      <p className="hint">Filled from the link; you can also edit them by hand.</p>
      <label>
        Organization <small>(first part after dev.azure.com/)</small>
        <input
          value={cfg.org}
          placeholder="my-org"
          onChange={(e) => setCfg({ ...cfg, org: e.target.value })}
        />
      </label>
      <label>
        Project <small>(second part of the URL)</small>
        <input
          value={cfg.project}
          placeholder="My Project"
          onChange={(e) => setCfg({ ...cfg, project: e.target.value })}
        />
      </label>

      <h3>3. Personal Access Token</h3>
      <p className="hint">
        Azure DevOps → top-right user icon → <em>Personal access tokens</em> → New Token → scope{" "}
        <strong>Work Items: Read &amp; write</strong>.{" "}
        {cfg.org && (
          <a
            href="#"
            onClick={(e) => (
              e.preventDefault(), openExternal(`https://dev.azure.com/${cfg.org}/_usersSettings/tokens`)
            )}
          >
            Open the token page
          </a>
        )}
      </p>
      <input
        className="wide"
        type="password"
        value={pat}
        placeholder={cfg.has_pat ? "stored on the server — leave empty to keep" : "paste your token"}
        onChange={(e) => setPat(e.target.value)}
      />
      <p>
        <button onClick={() => test("azure", () => api.testAzure(cfg.org, cfg.project, pat || null))}>
          <Plug size={14} /> Test connection
        </button>{" "}
        {result("azure")}
      </p>

      <h3>4. Closed tickets</h3>
      <p className="hint">Closed/Done tickets changed within this many days stay on the board (0 = all). Applied on the next sync.</p>
      <input
        type="number"
        min={0}
        value={cfg.closed_days}
        onChange={(e) => setCfg({ ...cfg, closed_days: Math.max(0, Number(e.target.value) || 0) })}
      />{" "}
      days

      <h3>5. Team epic</h3>
      <p className="hint">Title of the Epic whose tickets you dispatch to your team (see the Team tab).</p>
      <input
        value={cfg.team_epic}
        placeholder="DevOps"
        onChange={(e) => setCfg({ ...cfg, team_epic: e.target.value })}
      />{" "}
      <button onClick={() => test("epic", async () => `${(await api.teamItems()).items.length} open tickets found`)}>
        <Plug size={14} /> Test epic
      </button>{" "}
      {result("epic")}
      <p className="hint">
        Your team: the Team tab only proposes these people (everyone seen on the Epic if the list is empty). You do
        not need to add yourself: the “Me” button always works. Type a name or email to pick from the Epic's people,
        or enter a full email.
      </p>
      <div className="chips">
        {team.map((m) => (
          <span key={m.email} className="chip" title={m.email}>
            {m.name}
            <button
              type="button"
              className="icon"
              title="Remove"
              onClick={() => setCfg({ ...cfg, team_members: serializeMembers(team.filter((x) => x.email !== m.email)) })}
            >
              <X size={12} />
            </button>
          </span>
        ))}
        <PersonPicker
          people={candidates.filter((c) => !team.some((m) => m.email.toLowerCase() === c.email.toLowerCase()))}
          placeholder="add a member…"
          onPick={(m) => setCfg({ ...cfg, team_members: serializeMembers([...team, m]) })}
        />
      </div>

      <h3>6. Outlook calendar (meetings)</h3>
      <p className="hint">
        Outlook on the web → Settings → Calendar → Shared calendars → <em>Publish a calendar</em> → permission
        “Can view all details” → copy the <strong>ICS</strong> link. It is a secret link, stored in the OS keyring.
        Leave empty to keep the current one.
      </p>
      <input
        className="wide"
        type="password"
        value={ics}
        placeholder={cfg.has_ics ? "stored on the server" : "https://outlook.office365.com/owa/calendar/…/calendar.ics"}
        onChange={(e) => setIcs(e.target.value)}
      />
      <button onClick={() => test("ics", () => api.testIcs(ics || null))}>
        <Plug size={14} /> Test calendar
      </button>{" "}
      {result("ics")}
      {cfg.has_ics && (
        <button
          onClick={async () => {
            await api.saveIcs("");
            setCfg(await api.getConfig());
          }}
        >
          Remove
        </button>
      )}

      <h3>7. Time zone</h3>
      <p className="hint">Used for days, mornings/afternoons (AM before 13:00) and clocks in the Planning. Empty = this computer's zone.</p>
      <input
        list="timezones"
        value={cfg.timezone}
        placeholder="e.g. Europe/Paris"
        onChange={(e) => setCfg({ ...cfg, timezone: e.target.value })}
      />
      <datalist id="timezones">
        {(Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone").map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>

      <Downloads />

      <h3>8. Server</h3>
      <p className="hint">
        Your data, the Azure token and the calendar link live on the Timetrack server.
      </p>
      <p>
        <button
          onClick={async () => {
            await setConnection(null);
            location.reload();
          }}
        >
          Disconnect
        </button>
      </p>

      <p>
        <button
          onClick={async () => {
            try {
              await api.setTimezone(cfg.timezone.trim());
              setTimezone(cfg.timezone.trim());
              await api.saveConfig(cfg.org, cfg.project, pat || null);
              await api.setClosedDays(cfg.closed_days);
              await api.setTeamEpic(cfg.team_epic);
              await api.setTeamMembers(cfg.team_members);
              if (ics.trim()) await api.saveIcs(ics);
              setIcs("");
              setPat("");
              setCfg(await api.getConfig());
              setMsg("Saved. Now use “Sync Azure” in the Board tab.");
            } catch (e) {
              setMsg(String(e));
            }
          }}
        >
          Save
        </button>{" "}
        {msg && <span className="msg">{msg}</span>}
      </p>
    </section>
  );
}
