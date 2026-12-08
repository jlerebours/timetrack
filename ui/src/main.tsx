import React from "react";
import ReactDOM from "react-dom/client";
import { Compact } from "./Compact";
import { Main } from "./App";
import "./style.css";

const compact = new URLSearchParams(window.location.search).get("view") === "compact";
document.body.classList.toggle("compact-body", compact);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{compact ? <Compact /> : <Main />}</React.StrictMode>,
);
