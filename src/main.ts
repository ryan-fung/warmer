/// <reference types="vite/client" />
import "./styles/main.css";
import { WarmerController } from "./engine/warmerController";
import { mountWarmerApp } from "./ui/app";

const appRoot = document.querySelector<HTMLElement>("#app");

if (appRoot) {
  const controller = new WarmerController();
  mountWarmerApp(appRoot, controller);
}
