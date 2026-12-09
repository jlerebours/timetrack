import React from "react";
import ReactDOM from "react-dom/client";
import { Main } from "./App";
import { loadTimezone } from "./api";
import "./style.css";

loadTimezone().finally(() =>
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode><Main /></React.StrictMode>,
  ),
);
