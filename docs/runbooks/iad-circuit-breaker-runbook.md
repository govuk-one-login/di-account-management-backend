# IAD Circuit Breaker Runbook

## Overview

This runbook explains how to manually **trip** (stop) and **reset** (resume) the Inactive Account Deletion (IAD) circuit breaker for the account management backend.

- [Who can do this](#who-can-do-this)
- [Tripping the breaker manually](#tripping-the-breaker-manually)
- [Checking the breaker state](#checking-the-breaker-state)
- [Resetting the breaker](#resetting-the-breaker)
- [Troubleshooting](#troubleshooting)

The IAD process is owned by the **Home team** in the **Accounts pod**.

Slack channel: **[#di-one-login-home-tech](https://gds.slack.com/archives/C011Y5SAY3U)**

## Context

Inactive accounts are deleted automatically every day. Guardrails are in place, but there is a small risk that accounts may be deleted by mistake. The circuit breaker lets anyone handling out-of-hours issues stop all deletions straight away, without needing a Home team developer.

When the breaker is tripped:

- `query-and-dispatch-inactive-accounts` stops dispatching accounts for deletion on its next page of results
- `process-inactive-account` stops processing deletions and returns any queued messages to SQS as batch failures so they are retried later rather than dropped. If the breaker stays tripped for long enough, those messages may move to the dead-letter queue and will need redriving once the breaker is reset.
- Accounts which have already been deleted are not restored

**If in doubt, trip the breaker.** Tripping is safe and reversible. Resetting must be done by a Home team developer.

### How the breaker works

The breaker state lives in the `inactive_account_circuit_breaker` DynamoDB table. The table is an append-only log:

| Attribute      | Type    | Description                                               |
| -------------- | ------- | --------------------------------------------------------- |
| `pk`           | String  | Always `IAD`                                              |
| `datetime`     | Number  | Epoch **milliseconds** when the record was written        |
| `enabled`      | Boolean | `false` = tripped (deletions stopped), `true` = running   |
| `metadataJson` | String  | JSON string describing who/what changed the state and why |

Only the record with the **highest `datetime`** counts. Records should never be edited or deleted, because they are the audit history of the breaker.

## Who can do this

| Action            | Who                                            | How                                                                 |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------- |
| Trip the breaker  | Level 2 service desk (TSD), on-call developers | `ApprovedServiceSupport` (TEAM) → runbook role → invoke trip Lambda |
| Trip the breaker  | Home team developers                           | As above, or via a TEAM-approved admin role                         |
| Reset the breaker | Home team developers only                      | TEAM-approved role with write access to the table                   |

Support staff **cannot** write to the circuit breaker table directly. The runbook role can only invoke the trip Lambda.

### Resources by environment

| Environment | AWS account  | Trip Lambda function name                                  |
| ----------- | ------------ | ---------------------------------------------------------- |
| dev         | 985326104449 | `dev-account-mgmt-backend-trip-iad-circuit-breaker`        |
| production  | 026991849909 | `production-account-mgmt-backend-trip-iad-circuit-breaker` |

Runbook role (same in every account): `runbooks/account-mgmt-backend-Runbook-IadCircuitBreaker-Trip`

## Tripping the breaker manually

### 1. Get access

- Raise a TEAM request for `ApprovedServiceSupport` on the account management backend production AWS account (`026991849909`)
- Once approved, sign in at https://uk-digital-identity.awsapps.com/start with the `ApprovedServiceSupport` role

### 2. Assume the runbook role and invoke the trip Lambda

Open **CloudShell** (region `eu-west-2`) from the `ApprovedServiceSupport` session, or use a local terminal signed in with that role, and run:

```bash
ACCOUNT_ID=026991849909
ENVIRONMENT=production
REASON="<short reason, e.g. INC-1234 suspected incorrect deletions>"

CREDS=$(aws sts assume-role \
  --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/runbooks/account-mgmt-backend-Runbook-IadCircuitBreaker-Trip" \
  --role-session-name "${USER:-support}-iad-trip" \
  --query Credentials --output json)

export AWS_ACCESS_KEY_ID=$(echo "$CREDS" | jq -r .AccessKeyId)
export AWS_SECRET_ACCESS_KEY=$(echo "$CREDS" | jq -r .SecretAccessKey)
export AWS_SESSION_TOKEN=$(echo "$CREDS" | jq -r .SessionToken)

aws lambda invoke \
  --region eu-west-2 \
  --function-name "${ENVIRONMENT}-account-mgmt-backend-trip-iad-circuit-breaker" \
  --cli-binary-format raw-in-base64-out \
  --payload "$(jq -nc --arg reason "$REASON" '{reason: $reason}')" \
  /dev/stdout
```

The `reason` must be 1–500 characters. Do **not** include personal data (names, email addresses, subject IDs). Reference an incident or ticket number instead.

### 3. Check the response

| Response                          | Meaning                                                      |
| --------------------------------- | ------------------------------------------------------------ |
| `{"status":"TRIPPED"}`            | The breaker has been tripped. Deletions are stopped.         |
| `{"status":"ALREADY_TRIPPED"}`    | The breaker was already tripped. Deletions are stopped.      |
| `"errorMessage":"Invalid event…"` | The payload was wrong. Check that `reason` is set and retry. |
| `AccessDenied` on `assume-role`   | See [Troubleshooting](#troubleshooting).                     |

### 4. Tell the Home team

Post in [#di-one-login-home-tech](https://gds.slack.com/archives/C011Y5SAY3U) tagging `@one-login-home-developers` with:

- the time you tripped the breaker
- the reason
- the response you received

The Home team will investigate and reset the breaker when it is safe to do so.

## Checking the breaker state

The trip Lambda writes a `warn` log entry `IAD circuit breaker manually tripped` to the log group:

```
/aws/lambda/<environment>-account-mgmt-backend-trip-iad-circuit-breaker
```

Each invocation is also recorded in CloudTrail as a `lambda:Invoke` event against the runbook role session, which identifies who tripped the breaker.

Home team developers can check the current state by querying the latest record:

```bash
aws dynamodb query \
  --region eu-west-2 \
  --table-name inactive_account_circuit_breaker \
  --key-condition-expression "pk = :pk" \
  --expression-attribute-values '{":pk":{"S":"IAD"}}' \
  --no-scan-index-forward \
  --consistent-read \
  --max-items 1
```

`"enabled": {"BOOL": false}` means the breaker is tripped.

## Resetting the breaker

**Home team developers only.** Only reset once the cause of the trip has been investigated and resolved.

1. Raise a TEAM request for a role with write access to `inactive_account_circuit_breaker` on the relevant account.
2. Add a **new** record with `enabled: true`. Do not edit or delete the tripped record.

   ```bash
   aws dynamodb put-item \
     --region eu-west-2 \
     --table-name inactive_account_circuit_breaker \
     --item "{
       \"pk\": {\"S\": \"IAD\"},
       \"datetime\": {\"N\": \"$(date +%s000)\"},
       \"enabled\": {\"BOOL\": true},
       \"metadataJson\": {\"S\": \"{\\\"trigger\\\":\\\"manual\\\",\\\"reason\\\":\\\"Reset after <ticket/incident>\\\"}\"}
     }"
   ```

   If using the console (DynamoDB → Tables → `inactive_account_circuit_breaker` → Create item → JSON view, with "View DynamoDB JSON" **off**):

   ```json
   {
     "pk": "IAD",
     "datetime": 1796922705000,
     "enabled": true,
     "metadataJson": "{\"trigger\":\"manual\",\"reason\":\"Reset after <ticket/incident>\"}"
   }
   ```

   Replace `datetime` with the **current** time in epoch milliseconds (`date +%s000`).

3. Run the [query above](#checking-the-breaker-state) and confirm the latest record has `enabled: true`.
4. Post in the Slack thread that the breaker has been reset.

### Common mistakes when resetting

- **`datetime` in seconds or as a date string**: it must be a Number in epoch milliseconds (13 digits).
- **`datetime` in the past**: the reset record sorts below the tripped record and has no effect. The trip Lambda will keep returning `ALREADY_TRIPPED`.
- **`datetime` in the future**: the reset record will outrank any genuine trip made before that time, so a real trip would appear to have no effect.
- **`enabled` as the string `"true"`**: it must be a Boolean.
- **`metadataJson` as a nested map**: it must be a String containing JSON.

Incorrect types cause the circuit breaker schema validation to fail, which stops the IAD Lambdas.

## Troubleshooting

### `AccessDenied` when assuming the runbook role

- Check that your TEAM request for `ApprovedServiceSupport` has been approved and has not expired. The `AWSReservedSSO_ApprovedServiceSupport*` role only exists in the account while a TEAM grant is active.
- Check that you are signed in to the correct account.
- The runbook role trusts only `AWSReservedSSO_ApprovedServiceSupport*` principals. Other permission sets (for example `ReadOnlyAccess`, `SupportReadAccess`, `SupportRotaReadAccess`, `AdministratorAccess`) cannot assume it.

If it still fails, escalate to the Home team in Slack. A Home team developer can trip the breaker on your behalf.

### `AccessDenied` when invoking the Lambda

Make sure you invoke the function **without** a qualifier (no `:live` or version suffix). The runbook role can only invoke the unqualified function ARN.
