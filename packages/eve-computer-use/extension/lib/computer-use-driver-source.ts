import clientMjsSource from "./driver/client.mjs?raw";
import pointerMotionMjsSource from "./driver/pointer-motion.mjs?raw";
import serverMjsSource from "./driver/server.mjs?raw";
import stateMjsSource from "./driver/state.mjs?raw";
import typingMjsSource from "./driver/typing.mjs?raw";

export const SERVER_MJS_SOURCE: string = serverMjsSource;
export const CLIENT_MJS_SOURCE: string = clientMjsSource;
export const TYPING_MJS_SOURCE: string = typingMjsSource;
export const POINTER_MOTION_MJS_SOURCE: string = pointerMotionMjsSource;

const PACKAGE_JSON_SOURCE =
  '{\n  "name": "computer-use-driver",\n  "private": true,\n  "type": "module",\n  "dependencies": {\n    "@trycua/cua-driver": "0.12.5"\n  }\n}\n';

export const COMPUTER_USE_DRIVER_SOURCES: {
  readonly "server.mjs": string;
  readonly "client.mjs": string;
  readonly "state.mjs": string;
  readonly "typing.mjs": string;
  readonly "pointer-motion.mjs": string;
  readonly "package.json": string;
} = {
  "server.mjs": SERVER_MJS_SOURCE,
  "client.mjs": CLIENT_MJS_SOURCE,
  "state.mjs": stateMjsSource,
  "typing.mjs": TYPING_MJS_SOURCE,
  "pointer-motion.mjs": POINTER_MOTION_MJS_SOURCE,
  "package.json": PACKAGE_JSON_SOURCE,
};
