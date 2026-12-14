package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

type UserAccount struct {
	ID                    string    `json:"id"`
	Name                  string    `json:"name"`
	Email                 string    `json:"email"`
	Role                  string    `json:"role"` // "EXAMINEE" or "PROCTOR"
	PasswordHash          string    `json:"-"`
	EnrolledFaceEmbedding []float64 `json:"enrolled_face_embedding,omitempty"`
	EnrolledPitchHz       float64   `json:"enrolled_pitch_hz"`
	EnrolledDwellMs       float64   `json:"enrolled_dwell_ms"`
	EnrolledFlightMs      float64   `json:"enrolled_flight_ms"`
}

type AuthClaims struct {
	Sub   string `json:"sub"`
	Name  string `json:"name"`
	Email string `json:"email"`
	Role  string `json:"role"`
	Iat   int64  `json:"iat"`
	Exp   int64  `json:"exp"`
}

func authJWTSecret() string {
	return envOrDefault("AUTH_JWT_SECRET", "PROCTORGUARD_AUTH_HMAC_SECRET_2026")
}

func hashPassword(password, salt string) string {
	dk := pbkdf2SHA256PG([]byte(password), []byte(salt), 4096)
	return salt + ":" + hex.EncodeToString(dk)
}

func verifyPassword(password, stored string) bool {
	parts := strings.SplitN(stored, ":", 2)
	if len(parts) != 2 {
		return false
	}
	expected := hashPassword(password, parts[0])
	return subtle.ConstantTimeCompare([]byte(expected), []byte(stored)) == 1
}

func signAuthJWT(user *UserAccount) (string, error) {
	headerBytes, err := json.Marshal(map[string]string{"alg": "HS256", "typ": "JWT"})
	if err != nil {
		return "", err
	}
	now := time.Now().Unix()
	claims := AuthClaims{
		Sub:   user.ID,
		Name:  user.Name,
		Email: user.Email,
		Role:  user.Role,
		Iat:   now,
		Exp:   now + 28800, // 8 hours
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	signingInput := enc.EncodeToString(headerBytes) + "." + enc.EncodeToString(payloadBytes)
	mac := hmac.New(sha256.New, []byte(authJWTSecret()))
	mac.Write([]byte(signingInput))
	sig := enc.EncodeToString(mac.Sum(nil))
	return signingInput + "." + sig, nil
}

func verifyAuthJWT(token string) (*AuthClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("invalid_token_format")
	}
	signingInput := parts[0] + "." + parts[1]
	mac := hmac.New(sha256.New, []byte(authJWTSecret()))
	mac.Write([]byte(signingInput))
	expectedSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(parts[2]), []byte(expectedSig)) != 1 {
		return nil, fmt.Errorf("invalid_token_signature")
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("invalid_token_encoding")
	}
	var claims AuthClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, fmt.Errorf("invalid_token_claims")
	}
	if time.Now().Unix() > claims.Exp {
		return nil, fmt.Errorf("token_expired")
	}
	return &claims, nil
}

func extractBearerToken(r *http.Request) string {
	authHeader := r.Header.Get("Authorization")
	if strings.HasPrefix(authHeader, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	}
	if qTok := r.URL.Query().Get("token"); qTok != "" {
		return strings.TrimSpace(qTok)
	}
	return ""
}

func requireRole(allowedRoles []string, next func(http.ResponseWriter, *http.Request, *AuthClaims)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		enableCORS(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusOK)
			return
		}
		tok := extractBearerToken(r)
		if tok == "" {
			w.Header().Set("Content-Type", "application/json")
			http.Error(w, `{"error":"unauthorized_missing_token"}`, http.StatusUnauthorized)
			return
		}
		claims, err := verifyAuthJWT(tok)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			http.Error(w, fmt.Sprintf(`{"error":"unauthorized_%s"}`, err.Error()), http.StatusUnauthorized)
			return
		}
		if len(allowedRoles) > 0 {
			permitted := false
			for _, role := range allowedRoles {
				if claims.Role == role {
					permitted = true
					break
				}
			}
			if !permitted {
				w.Header().Set("Content-Type", "application/json")
				http.Error(w, `{"error":"forbidden_insufficient_role"}`, http.StatusForbidden)
				return
			}
		}
		next(w, r, claims)
	}
}
