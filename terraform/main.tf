data "aws_caller_identity" "current" {}

# 1. Read existing running EC2 metadata (VPC, Subnet, Security Groups)
data "aws_instance" "app_server" {
  instance_id = var.existing_ec2_id
}

data "aws_subnet" "ec2_subnet" {
  id = data.aws_instance.app_server.subnet_id
}

data "aws_subnets" "vpc_subnets" {
  filter {
    name   = "vpc-id"
    values = [data.aws_subnet.ec2_subnet.vpc_id]
  }
}

# 2. Isolated RDS Security Group: ONLY allows port 5432 from our target EC2
resource "aws_security_group" "rds_sg" {
  name        = "banking-ledger-rds-sg-${var.environment}"
  description = "Allow PostgreSQL (5432) exclusively from target EC2 security groups"
  vpc_id      = data.aws_subnet.ec2_subnet.vpc_id

  ingress {
    description     = "PostgreSQL from EC2 app server only"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = tolist(data.aws_instance.app_server.vpc_security_group_ids)
  }

  tags = {
    Name = "banking-ledger-rds-sg-${var.environment}"
  }
}

# 3. Private RDS PostgreSQL 16 (No Public IP, Encrypted Storage, Auto Backups)
resource "aws_db_subnet_group" "ledger_db_subnets" {
  name       = "banking-ledger-db-subnets-${var.environment}"
  subnet_ids = data.aws_subnets.vpc_subnets.ids

  tags = {
    Name = "banking-ledger-db-subnets-${var.environment}"
  }
}

resource "aws_db_instance" "ledger_postgres" {
  identifier              = "banking-ledger-${var.environment}-db"
  engine                  = "postgres"
  engine_version          = "16"
  instance_class          = var.rds_instance_class
  allocated_storage       = 20
  max_allocated_storage   = 50
  storage_type            = "gp3"
  storage_encrypted       = true
  db_name                 = var.db_name
  username                = var.db_username
  password                = var.db_password
  db_subnet_group_name    = aws_db_subnet_group.ledger_db_subnets.name
  vpc_security_group_ids  = [aws_security_group.rds_sg.id]
  publicly_accessible     = false
  backup_retention_period = 7
  skip_final_snapshot     = true

  tags = {
    Name = "banking-ledger-${var.environment}-db"
  }
}

# 4. Private S3 Vault (Statements, Daily Audit Snapshots & Encrypted DB Backups)
resource "aws_s3_bucket" "ledger_vault" {
  bucket = "369-banking-ledger-${var.environment}-${data.aws_caller_identity.current.account_id}"

  tags = {
    Name = "369-banking-ledger-${var.environment}-vault"
  }
}

resource "aws_s3_bucket_public_access_block" "ledger_vault_block" {
  bucket                  = aws_s3_bucket.ledger_vault.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "ledger_vault_versioning" {
  bucket = aws_s3_bucket.ledger_vault.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "ledger_vault_sse" {
  bucket = aws_s3_bucket.ledger_vault.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# 5. Least-Privilege IAM Policy (S3 Vault + Amazon SES SendEmail)
resource "aws_iam_policy" "ledger_app_policy" {
  name        = "369-banking-ledger-${var.environment}-policy"
  description = "Least-privilege access to S3 vault and Amazon SES for Banking Ledger"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LedgerS3VaultAccess"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:ListBucket"
        ]
        Resource = [
          aws_s3_bucket.ledger_vault.arn,
          "${aws_s3_bucket.ledger_vault.arn}/*"
        ]
      },
      {
        Sid    = "LedgerSESSendEmail"
        Effect = "Allow"
        Action = [
          "ses:SendEmail",
          "ses:SendRawEmail"
        ]
        Resource = "*"
      }
    ]
  })
}
