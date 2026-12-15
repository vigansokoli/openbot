import { expect, test } from "bun:test"
import { effortChoices } from "../src/details/BrainSection.tsx"

test("a saved effort the model list does not offer stays a choice, so the Effort menu shows it", () => {
  expect(effortChoices(["low", "high"], "high")).toEqual(["low", "high"])
  expect(effortChoices(["low", "high"], "max")).toEqual(["low", "high", "max"])
  expect(effortChoices([], "high")).toEqual(["high"])
  expect(effortChoices([], undefined)).toEqual([])
})
