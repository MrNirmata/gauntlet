import type { Flag, Positional } from "../base/command.ts";

// What more than one command of the desk takes.
export const CONFIG: Positional = {
  name: "config",
  describe: "the desk file",
  required: true,
};
export const JSON_FLAG: Flag = {
  name: "json",
  type: "boolean",
  describe: "print one JSON object",
};
export const JOURNAL: Flag = {
  name: "journal",
  type: "string",
  value: "<dir>",
  describe: "the directory of the journal",
  required: true,
};
export const LIMITS: Flag = {
  name: "limits",
  type: "string",
  value: "<file>",
  describe: "the limits of the risk gate",
  required: true,
};
export const DATA: Flag = {
  name: "data",
  type: "string",
  value: "<dir>",
  describe: "the dataset the bars start with, and the symbols",
  required: true,
};
export const BY: Flag = {
  name: "by",
  type: "string",
  value: "<person>",
  describe: "who does this",
  required: true,
};
export const REASON: Flag = {
  name: "reason",
  type: "string",
  value: "<text>",
  describe: "why, for the journal",
  required: true,
};
export const CAPITAL: Flag = {
  name: "capital",
  type: "string",
  value: "<amount>",
  describe: "what a new paper account starts with, default 100000",
};
