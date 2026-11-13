// Syntax checks run when the user saves. They only ever produce warnings:
// the user decides whether to save a file with errors in it.
import { parse as parseToml } from "smol-toml";
import { LineCounter, parseAllDocuments } from "yaml";

const firstLine = (text) => String(text).split("\n")[0].trim();

function json(text) {
  if (text.trim() === "") return ["The file is empty, which is not valid JSON."];
  try {
    JSON.parse(text);
    return [];
  } catch (err) {
    return [firstLine(err.message)];
  }
}

function yaml(text) {
  const lineCounter = new LineCounter();
  const problems = [];
  for (const doc of parseAllDocuments(text, { lineCounter, prettyErrors: true })) {
    for (const error of doc.errors || []) problems.push(firstLine(error.message));
  }
  return problems;
}

function xml(text) {
  // DOMParser never runs scripts and never fetches external entities or DTDs.
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const error = doc.getElementsByTagName("parsererror")[0];
  if (!error) return [];
  const detail = error.querySelector("div")?.textContent || error.textContent;
  return [firstLine(detail) || "The XML is not well-formed."];
}

function toml(text) {
  try {
    parseToml(text);
    return [];
  } catch (err) {
    return [firstLine(err.message)];
  }
}

const VALIDATORS = { json, yaml, yml: yaml, xml, toml };

/** @returns {string[]} problems found (at most five); empty when the text is fine or the type has no checker */
export function validate(ext, text) {
  const check = VALIDATORS[ext];
  return check ? check(text).slice(0, 5) : [];
}

export const canValidate = (ext) => ext in VALIDATORS;
