#!/usr/bin/env sh
# Nightly logical backup to S3, on top of RDS automated backups.
# Cron: 30 1 * * * /opt/logbook/deploy/backup.sh >> /var/log/logbook-backup.log 2>&1
# Needs: mysqldump, aws cli, an instance role allowed to s3:PutObject on the bucket.
set -eu
: "${DB_HOST:?}" "${DB_USER:?}" "${DB_PASSWORD:?}" "${DB_NAME:?}" "${BACKUP_BUCKET:?}"
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
FILE="/tmp/${DB_NAME}-${STAMP}.sql.gz"
MYSQL_PWD="$DB_PASSWORD" mysqldump -h "$DB_HOST" -u "$DB_USER" --single-transaction --routines --set-gtid-purged=OFF "$DB_NAME" | gzip > "$FILE"
aws s3 cp "$FILE" "s3://${BACKUP_BUCKET}/mysql/${STAMP}.sql.gz" --storage-class STANDARD_IA
rm -f "$FILE"
echo "backup ok ${STAMP}"
