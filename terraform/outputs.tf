output "rds_endpoint" {
  description = "Private RDS PostgreSQL endpoint (accessible only from target EC2)"
  value       = aws_db_instance.ledger_postgres.endpoint
}

output "rds_security_group_id" {
  description = "Isolated Security Group ID attached to RDS"
  value       = aws_security_group.rds_sg.id
}

output "s3_vault_bucket" {
  description = "Private S3 bucket name for statements, audit logs, and backups"
  value       = aws_s3_bucket.ledger_vault.bucket
}

output "iam_policy_arn" {
  description = "Least-privilege IAM Policy ARN for S3 Vault and Amazon SES"
  value       = aws_iam_policy.ledger_app_policy.arn
}

output "target_ec2_private_ip" {
  description = "Private IP of existing EC2 instance in VPC"
  value       = data.aws_instance.app_server.private_ip
}
