package config

import "os"

type Config struct {
	DatabaseURL  string
	RedisURL     string
	KafkaBrokers string
	HTTPAddr     string
}

func Load() Config {
	return Config{
		DatabaseURL:  envOr("DATABASE_URL", "postgres://finlego:finlego_dev@localhost:5432/ledger?sslmode=disable"),
		RedisURL:     envOr("REDIS_URL", "redis://localhost:6379"),
		KafkaBrokers: envOr("KAFKA_BROKERS", "localhost:9092"),
		HTTPAddr:     envOr("HTTP_ADDR", ":8080"),
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
