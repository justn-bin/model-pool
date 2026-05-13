import { redactSecrets, scanForSecrets } from "../../src/scanner/secretScanner.js";

describe('secretScanner', () => {
  it('detects and redacts .env-style keys', () => {
    const input = "MY_SECRET_KEY=supersecretvalue123";
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("env_key");
    expect(findings[0]?.match).toBe("MY_SECRET_KEY=***REDACTED***");
    const { redacted } = redactSecrets(input);
    expect(redacted).toContain("***REDACTED***");
    expect(redacted).not.toContain("supersecretvalue123");
  });

  it('detects OpenAI keys', () => {
    const input = "sk-abc123def456ghi789jkl012";
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("openai_key");
    expect(findings[0]?.match).toBe("sk-***REDACTED***");
  });

  it('detects GitHub tokens', () => {
    const input = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("github_token");
    expect(findings[0]?.match).toBe("gh***REDACTED***");
  });

  it('detects JWTs', () => {
    const input = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("jwt");
    expect(findings[0]?.match).toBe("***JWT_REDACTED***");
  });

  it('detects AWS access keys', () => {
    const input = "AKIAIOSFODNN7EXAMPLE";
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("aws_access_key");
    expect(findings[0]?.match).toBe("AKIA***REDACTED***");
  });

  it('detects SSH private key blocks', () => {
    const input = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC...\n-----END PRIVATE KEY-----`;
    const findings = scanForSecrets(input);
    expect(findings.length).toBe(1);
    expect(findings[0]?.type).toBe("ssh_private_key");
    expect(findings[0]?.match).toContain("***REDACTED***");
  });

  it("redacts using original match ranges without leaving suffixes", () => {
    const input = "token=ghp_exampletokenexampletoken1234567890";
    const { redacted, findings } = redactSecrets(input);

    expect(findings).toEqual([expect.objectContaining({ type: "github_token", match: "gh***REDACTED***" })]);
    expect(redacted).toBe("token=gh***REDACTED***");
    expect(redacted).not.toContain("exampletoken");
    expect(JSON.stringify(findings)).not.toContain("exampletoken");
  });
});
