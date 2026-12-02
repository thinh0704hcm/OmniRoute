"use client";

import { Button, Input, Notice } from "@/shared/components";
import { providerText, type ProviderMessageTranslator } from "../../providerCredentialText";
import type { WebAccountForm } from "./webAccountForm";

export function WebAccountSignInFields({
  fields,
  onChange,
  requiresTotp,
  editing,
  disabled,
  t,
}: {
  fields: WebAccountForm;
  onChange: (fields: WebAccountForm) => void;
  requiresTotp: boolean;
  editing?: boolean;
  disabled: boolean;
  t: ProviderMessageTranslator;
}) {
  return (
    <div className="flex flex-col gap-3">
      {editing && (
        <p className="text-xs text-text-muted">
          {providerText(
            t,
            "webAccountKeepSignIn",
            "Leave all fields blank to keep the current sign-in."
          )}
        </p>
      )}
      <Input
        label={providerText(t, "webAccountEmail", "Email")}
        type="email"
        value={fields.account}
        disabled={disabled}
        autoComplete="off"
        onChange={(event) => onChange({ ...fields, account: event.target.value })}
      />
      <Input
        label={providerText(t, "webAccountPassword", "Password")}
        type="password"
        value={fields.password}
        disabled={disabled}
        autoComplete="off"
        onChange={(event) => onChange({ ...fields, password: event.target.value })}
      />
      <Input
        label={
          requiresTotp
            ? providerText(t, "webAccountTotpRequired", "2FA secret (required)")
            : providerText(t, "webAccountTotpOptional", "2FA secret (optional)")
        }
        hint={
          !requiresTotp
            ? providerText(
                t,
                "webAccountPhoneHint",
                "If you leave this blank, approve the sign-in on your phone when asked."
              )
            : undefined
        }
        type="password"
        value={fields.totpSeed}
        disabled={disabled}
        autoComplete="off"
        onChange={(event) => onChange({ ...fields, totpSeed: event.target.value })}
      />
    </div>
  );
}

export function WebAccountModeButton({
  accountMode,
  onClick,
  disabled,
  t,
}: {
  accountMode: boolean;
  onClick: () => void;
  disabled: boolean;
  t: ProviderMessageTranslator;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="self-start"
      onClick={onClick}
      disabled={disabled}
    >
      {accountMode
        ? providerText(t, "webAccountUseCookie", "Session cookie instead")
        : providerText(t, "webAccountUseLogin", "Account sign-in instead")}
    </Button>
  );
}

export function WebAccountPhoneApproval({
  progress,
  t,
}: {
  progress: { matchNumber?: string };
  t: ProviderMessageTranslator;
}) {
  return (
    <Notice variant="info">
      <p role="status">
        {progress.matchNumber
          ? providerText(
              t,
              "webAccountPhoneMatch",
              "Waiting for phone approval. Match number: {number}",
              {
                number: progress.matchNumber,
              }
            )
          : providerText(t, "webAccountPhoneWaiting", "Waiting for phone approval.")}
      </p>
    </Notice>
  );
}
