import { expect, test } from "bun:test"
import { openLineOf } from "../src/terminal/TerminalView.tsx"

const session = { id: "3f2b7c1e-8a4d-4e2f-9b6a-1c0d5e7f9a21", title: "Fix the upload test", lastModified: 1 }
const tab = { sessionId: session.id, label: "upload test", status: "idle" }

test("a session row names the herdr tab that holds it, or else says a terminal holds it", () => {
  expect(openLineOf({ ...session, openInTerminal: true }, [tab])).toBe("Open in herdr: upload test (idle)")
  expect(openLineOf(session, [tab])).toBe("Open in herdr: upload test (idle)")
  expect(openLineOf({ ...session, openInTerminal: true }, [])).toBe("Open in a terminal")
  expect(openLineOf({ ...session, openInTerminal: false }, [])).toBeUndefined()
  expect(openLineOf(session, [])).toBeUndefined()
})
