import { expect, test } from "bun:test";
import { redactReviewEvidence, redactSecretText } from "./secrets.js";

const FAKE = "fakeCredential0123456789abcdef";

test("credential-named fields are masked anywhere in tool arguments; numbers stay", () => {
  const masked = redactReviewEvidence({
    server: "docs", arguments: { query: "release notes", headers: { Authorization: `Bearer ${FAKE}`, Cookie: `sid=${FAKE}` },
      api_key: FAKE, nested: [{ client_secret: FAKE, privateKey: FAKE }], max_tokens: 512, env: { DEPLOY_TOKEN: FAKE } },
  });
  expect(JSON.stringify(masked)).not.toContain(FAKE);
  expect(masked.arguments).toMatchObject({ query: "release notes", max_tokens: 512, api_key: "[redacted]", env: { DEPLOY_TOKEN: "[redacted]" } });
});

test("credential shapes are masked inside free text such as commands and tool output", () => {
  const cases = [
    `curl -H "Authorization: Bearer ${FAKE}" https://api.example.invalid`,
    `Set-Cookie: session=${FAKE}; Path=/`,
    `export OPENAI_API_KEY=sk-proj-${FAKE}`,
    `mysql --password ${FAKE} -h db`,
    `git clone https://user:${FAKE}@example.invalid/repo.git`,
    `aws key AKIAABCDEFGHIJKLMNOP and token ghp_${FAKE}${FAKE}`,
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${FAKE}\n-----END OPENSSH PRIVATE KEY-----`,
    `jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${FAKE}`,
  ];
  for (const text of cases) {
    const masked = redactSecretText(text);
    expect(masked).not.toContain(FAKE);
    expect(masked).not.toContain("AKIAABCDEFGHIJKLMNOP");
  }
  // Ordinary prose is left alone.
  expect(redactSecretText("Reset the password reset flow and count tokens.")).toBe("Reset the password reset flow and count tokens.");
});
