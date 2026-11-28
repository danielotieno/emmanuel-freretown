/**
 * Fills the six-digit code in for the member (FR-2, D65). Loaded only when the code step is
 * shown, so it adds nothing to the form's first load (NFR-2).
 *
 * - The SMS ends with `@<this site> #<code>`, so on Android Chrome the phone asks once whether
 *   to hand the code to this page (the WebOTP API). On iPhone the keyboard offers it by itself,
 *   from the field's `autocomplete="one-time-code"`.
 * - A paste of the whole SMS, or of the code with spaces around it, keeps the six digits.
 *
 * Nothing is submitted: the member still presses the button. `signal` ends the wait when the
 * step goes away.
 */
export default function fillCode(signal: AbortSignal): void {
  const input = document.getElementById("code") as HTMLInputElement | null;
  if (!input) return;

  input.addEventListener(
    "paste",
    (event) => {
      const code = /\d{6}/.exec(event.clipboardData?.getData("text") ?? "")?.[0];
      if (!code) return;
      event.preventDefault();
      input.value = code;
    },
    { signal },
  );

  if ("OTPCredential" in window) {
    navigator.credentials
      .get({ otp: { transport: ["sms"] }, signal } as CredentialRequestOptions)
      .then((credential) => {
        const code = (credential as { code?: string } | null)?.code;
        if (code && /^\d{6}$/.test(code)) input.value = code;
      })
      // No SMS came, the member said no, or the step went away: they type the code.
      .catch(() => undefined);
  }
}
