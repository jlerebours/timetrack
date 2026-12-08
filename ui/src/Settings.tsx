import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, Config } from "./api";
import { parseAzureUrl } from "./azureUrl";

export function Settings() {
  const [cfg, setCfg] = useState<Config>({ org: "", project: "", has_pat: false });
  const [pat, setPat] = useState("");
  const [link, setLink] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => {
    api.getConfig().then(setCfg);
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
              e.preventDefault(), openUrl(`https://dev.azure.com/${cfg.org}/_usersSettings/tokens`)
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
        placeholder={cfg.has_pat ? "stored in OS keyring — leave empty to keep" : "paste your token"}
        onChange={(e) => setPat(e.target.value)}
      />

      <p>
        <button
          onClick={async () => {
            try {
              await api.saveConfig(cfg.org, cfg.project, pat || null);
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
