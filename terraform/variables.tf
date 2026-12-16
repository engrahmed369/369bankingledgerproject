variable "aws_region" {
  description = "AWS region matching existing EC2 (us-east-2 Ohio)"
  type        = string
  default     = "us-east-2"
}

variable "environment" {
  description = "Deployment environment: production or staging"
  type        = string
  default     = "production"

  validation {
    condition     = contains(["production", "staging"], var.environment)
    error_message = "Environment must be either 'production' or 'staging'."
  }
}

variable "existing_ec2_id" {
  description = "Target running EC2 instance ID to attach decoupled RDS & S3"
  type        = string
  default     = "i-REPLACE_WITH_YOUR_EC2_ID"
}

variable "domain_name" {
  description = "Primary domain managed in Cloudflare DNS and Amazon SES"
  type        = string
  default     = "369aiventures.com"
}

variable "rds_instance_class" {
  description = "RDS PostgreSQL size (db.t4g.small for ~10k users prod, db.t4g.micro for staging)"
  type        = string
  default     = "db.t4g.small"
}

variable "db_name" {
  description = "PostgreSQL database name"
  type        = string
  default     = "banking_ledger"
}

variable "db_username" {
  description = "PostgreSQL master username"
  type        = string
  default     = "ledger_admin"
}

variable "db_password" {
  description = "PostgreSQL master password (pass via TF_VAR_db_password, never hardcode)"
  type        = string
  sensitive   = true
}
