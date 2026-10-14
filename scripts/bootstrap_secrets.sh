#!/usr/bin/env bash
# Create the stage's SecureString parameters once. Never overwrites existing values.
set -euo pipefail
STAGE="${STAGE:-dev}"; PROFILE="${PROFILE:-clickpe}"; REGION="${REGION:-ap-southeast-2}"

put_if_missing() {
  local name="/clickpe/${STAGE}/$1"
  if aws ssm get-parameter --name "$name" --profile "$PROFILE" --region "$REGION" >/dev/null 2>&1; then
    echo "exists:  $name"
  else
    aws ssm put-parameter --name "$name" --type SecureString --value "$(openssl rand -hex 24)" \
      --profile "$PROFILE" --region "$REGION" >/dev/null
    echo "created: $name"
  fi
}

put_if_missing db/password
put_if_missing webhook/secret
put_if_missing n8n/encryption_key
put_if_missing n8n/db_password
