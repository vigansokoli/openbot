import { expect, test } from "bun:test"
import { effortChoices, modelRowOf } from "../src/details/BrainSection.tsx"

test("a saved effort the model list does not offer stays a choice, so the Effort menu shows it", () => {
  expect(effortChoices(["low", "high"], "high")).toEqual(["low", "high"])
  expect(effortChoices(["low", "high"], "max")).toEqual(["low", "high", "max"])
  expect(effortChoices([], "high")).toEqual(["high"])
  expect(effortChoices([], undefined)).toEqual([])
})

test("a saved full model id selects the short-name row that stands for it", () => {
  const models = [
    { id: "default", label: "Default", default: true, resolvedModel: "claude-opus-5-5" },
    { id: "opus", label: "Opus", resolvedModel: "claude-opus-5-5" },
    { id: "sonnet", label: "Sonnet", resolvedModel: "claude-sonnet-5-5" },
    { id: "claude-opus-4-7", label: "Opus 4.7" },
  ]
  expect(modelRowOf(models, "claude-sonnet-5-5")?.id).toBe("sonnet")
  expect(modelRowOf(models, "claude-opus-5-5")?.id).toBe("opus")
  expect(modelRowOf(models, "claude-opus-4-7")?.id).toBe("claude-opus-4-7")
  expect(modelRowOf(models, "claude-opus-5-1")).toBeUndefined()
  expect(modelRowOf(models, undefined)).toBeUndefined()
})
