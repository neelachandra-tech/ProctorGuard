package main

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

type SessionVerificationRequest struct {
	SessionID    string `json:"session_id"`
	ExamineeID   string `json:"examinee_id"`
	ExamineeName string `json:"examinee_name,omitempty"`
	Course       string `json:"course,omitempty"`
	ExamID       string `json:"exam_id,omitempty"`
	DeviceToken  string `json:"device_token"`
	IsVM         bool   `json:"is_vm"`
}

type SessionVerificationResponse struct {
	Status        string `json:"status"`
	LiveKitToken  string `json:"livekit_token"`
	KafkaStreamID string `json:"kafka_stream_id"`
	MaxDurationMs int64  `json:"max_duration_ms"`
	IssuedAt      int64  `json:"issued_at"`
	SessionJWT    string `json:"session_jwt"`
}

type ActiveSession struct {
	SessionID    string `json:"session_id"`
	ExamineeID   string `json:"examinee_id"`
	ExamineeName string `json:"examinee_name"`
	Course       string `json:"course"`
	ExamID       string `json:"exam_id"`
	Status       string `json:"status"` // "ACTIVE", "SUBMITTED", "PAUSED", "TERMINATED"
	StartTimeMs  int64  `json:"start_time_ms"`
	DeviceToken  string `json:"device_token"`
	IsVM         bool   `json:"is_vm"`
}

type TelemetryEventRequest struct {
	SessionID    string                 `json:"session_id"`
	ExamineeID   string                 `json:"examinee_id"`
	ExamineeName string                 `json:"examinee_name,omitempty"`
	Course       string                 `json:"course,omitempty"`
	EventType    string                 `json:"event_type"`
	Severity     string                 `json:"severity"`
	Description  string                 `json:"description"`
	Metrics      map[string]interface{} `json:"metrics,omitempty"`
	TimestampMs  int64                  `json:"timestamp_ms"`
}

type KeystrokeTelemetryRequest struct {
	SessionID        string    `json:"session_id"`
	ExamineeID       string    `json:"examinee_id"`
	AverageDwellMs   float64   `json:"average_dwell_ms"`
	AverageFlightMs  float64   `json:"average_flight_ms"`
	BaselineDwellMs  float64   `json:"baseline_dwell_ms,omitempty"`
	BaselineFlightMs float64   `json:"baseline_flight_ms,omitempty"`
	FlightSamples    []float64 `json:"flight_samples,omitempty"`
	TimestampMs      int64     `json:"timestamp_ms"`
}

type GrievanceAppeal struct {
	ReferenceID   string `json:"reference_id"`
	SessionID     string `json:"session_id"`
	ExamineeID    string `json:"examinee_id"`
	ExamineeName  string `json:"examinee_name,omitempty"`
	AppealText    string `json:"appeal_text"`
	AuditHashSHA  string `json:"audit_hash_sha256,omitempty"`
	Status        string `json:"status"`
	SubmittedAtMs int64  `json:"submitted_at_ms"`
}

type SessionRegistry struct {
	mu          sync.RWMutex
	sessions    map[string]*ActiveSession
	users       map[string]*UserAccount
	exams       map[string]*ExamDefinition
	drafts      map[string]map[string]string
	submissions map[string]*ExamSubmission
	appeals     []GrievanceAppeal
}

var registry = &SessionRegistry{
	sessions:    make(map[string]*ActiveSession),
	users:       make(map[string]*UserAccount),
	exams:       make(map[string]*ExamDefinition),
	drafts:      make(map[string]map[string]string),
	submissions: make(map[string]*ExamSubmission),
	appeals:     make([]GrievanceAppeal, 0),
}

var sharedHTTPTransport = &http.Transport{
	MaxIdleConns:        128,
	MaxIdleConnsPerHost: 32,
	IdleConnTimeout:     60 * time.Second,
}

var fusionHTTPClient = &http.Client{Timeout: 800 * time.Millisecond, Transport: sharedHTTPTransport}
var aiHTTPClient = &http.Client{Timeout: 5 * time.Second, Transport: sharedHTTPTransport}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func resolveFusionURL() string {
	return strings.TrimRight(envOrDefault("FUSION_URL", "http://127.0.0.1:8081"), "/")
}

func resolveVisionURL() string {
	return strings.TrimRight(envOrDefault("VISION_URL", "http://127.0.0.1:8082"), "/")
}

func resolveAudioURL() string {
	return strings.TrimRight(envOrDefault("AUDIO_URL", "http://127.0.0.1:8083"), "/")
}

func resolveNLPURL() string {
	return strings.TrimRight(envOrDefault("NLP_URL", "http://127.0.0.1:8084"), "/")
}

func signLiveKitJWT(apiKey, apiSecret, identity, roomName string) string {
	headerBytes, _ := json.Marshal(map[string]string{
		"alg": "HS256",
		"typ": "JWT",
	})
	now := time.Now().Unix()
	payloadBytes, _ := json.Marshal(map[string]interface{}{
		"iss": apiKey,
		"sub": identity,
		"nbf": now - 5,
		"exp": now + 10800,
		"video": map[string]interface{}{
			"roomJoin":     true,
			"room":         roomName,
			"canPublish":   true,
			"canSubscribe": true,
		},
	})
	enc := base64.RawURLEncoding
	signingInput := enc.EncodeToString(headerBytes) + "." + enc.EncodeToString(payloadBytes)
	mac := hmac.New(sha256.New, []byte(apiSecret))
	mac.Write([]byte(signingInput))
	sig := enc.EncodeToString(mac.Sum(nil))
	return signingInput + "." + sig
}

func resolveRedisAddr() string {
	if addr := os.Getenv("REDIS_ADDR"); addr != "" {
		return addr
	}
	host := os.Getenv("REDIS_HOST")
	port := os.Getenv("REDIS_PORT")
	if host != "" {
		if port == "" {
			port = "6379"
		}
		return net.JoinHostPort(host, port)
	}
	return "127.0.0.1:6379"
}

var (
	redisPoolMu sync.Mutex
	redisConns  = make(map[string][]net.Conn)
)

func redisCommand(addr string, args ...string) (string, error) {
	var b strings.Builder
	fmt.Fprintf(&b, "*%d\r\n", len(args))
	for _, arg := range args {
		fmt.Fprintf(&b, "$%d\r\n%s\r\n", len(arg), arg)
	}
	payload := []byte(b.String())

	for attempt := 0; attempt < 2; attempt++ {
		var conn net.Conn
		reused := false
		redisPoolMu.Lock()
		if list := redisConns[addr]; len(list) > 0 {
			conn = list[len(list)-1]
			redisConns[addr] = list[:len(list)-1]
			reused = true
		}
		redisPoolMu.Unlock()

		if conn == nil {
			var err error
			conn, err = net.DialTimeout("tcp", addr, 300*time.Millisecond)
			if err != nil {
				return "", err
			}
		}

		_ = conn.SetDeadline(time.Now().Add(400 * time.Millisecond))
		if _, err := conn.Write(payload); err != nil {
			conn.Close()
			if reused && attempt == 0 {
				continue
			}
			return "", err
		}
		line, err := bufio.NewReader(conn).ReadString('\n')
		if err != nil {
			conn.Close()
			if reused && attempt == 0 {
				continue
			}
			return "", err
		}

		_ = conn.SetDeadline(time.Time{})
		redisPoolMu.Lock()
		if len(redisConns[addr]) < 8 {
			redisConns[addr] = append(redisConns[addr], conn)
			redisPoolMu.Unlock()
		} else {
			redisPoolMu.Unlock()
			conn.Close()
		}
		return strings.TrimSpace(line), nil
	}
	return "", fmt.Errorf("redis command failed after retry")
}

func forwardToFusionPath(path string, payload map[string]interface{}) {
	fBytes, err := json.Marshal(payload)
	if err != nil {
		return
	}
	u := resolveFusionURL() + path
	go func() {
		resp, err := fusionHTTPClient.Post(u, "application/json", bytes.NewBuffer(fBytes))
		if err == nil && resp != nil {
			resp.Body.Close()
		}
	}()
}

func forwardToFusion(payload map[string]interface{}) {
	forwardToFusionPath("/api/v1/fusion/ingest", payload)
}

func enableCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With")
}

func loginHandler(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Identifier string `json:"identifier"` // email or user ID (e.g. EX-9042)
		Password   string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_json"}`, http.StatusBadRequest)
		return
	}
	ident := strings.TrimSpace(strings.ToLower(req.Identifier))
	if ident == "" || req.Password == "" {
		http.Error(w, `{"error":"missing_credentials"}`, http.StatusBadRequest)
		return
	}

	seedDefaultData()
	registry.mu.RLock()
	var matched *UserAccount
	if u, ok := registry.users[ident]; ok {
		matched = u
	} else {
		for _, u := range registry.users {
			if strings.ToLower(u.ID) == ident {
				matched = u
				break
			}
		}
	}
	registry.mu.RUnlock()

	if matched == nil || !verifyPassword(req.Password, matched.PasswordHash) {
		http.Error(w, `{"error":"invalid_credentials"}`, http.StatusUnauthorized)
		return
	}

	tok, err := signAuthJWT(matched)
	if err != nil {
		http.Error(w, `{"error":"token_signing_failed"}`, http.StatusInternalServerError)
		return
	}

	lkKey := envOrDefault("LIVEKIT_API_KEY", "API_KEY_PROCTORGUARD")
	lkSecret := envOrDefault("LIVEKIT_API_SECRET", "SECRET_PROCTORGUARD_KEY_2026")
	lkRoom := "proctor-room"
	lkToken := signLiveKitJWT(lkKey, lkSecret, matched.ID, lkRoom)

	json.NewEncoder(w).Encode(map[string]interface{}{
		"token":         tok,
		"livekit_token": lkToken,
		"user":          matched,
	})
}

func registerHandler(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Name     string `json:"name"`
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_json"}`, http.StatusBadRequest)
		return
	}
	email := strings.TrimSpace(strings.ToLower(req.Email))
	name := strings.TrimSpace(req.Name)
	if email == "" || name == "" || len(req.Password) < 6 {
		http.Error(w, `{"error":"invalid_registration_fields"}`, http.StatusBadRequest)
		return
	}

	seedDefaultData()
	registry.mu.Lock()
	if _, exists := registry.users[email]; exists {
		registry.mu.Unlock()
		http.Error(w, `{"error":"email_already_registered"}`, http.StatusConflict)
		return
	}

	newID := randomHexID("EX-", 2)
	salt := randomHexID("pg_", 4)
	user := &UserAccount{
		ID:               newID,
		Name:             name,
		Email:            email,
		Role:             "EXAMINEE",
		PasswordHash:     hashPassword(req.Password, salt),
		EnrolledPitchHz:  140.0,
		EnrolledDwellMs:  110.0,
		EnrolledFlightMs: 135.0,
	}
	registry.users[email] = user
	registry.mu.Unlock()

	cfg := resolvePGConfig()
	if cfg.Addr != "" {
		go func(u *UserAccount) {
			q := fmt.Sprintf(
				"INSERT INTO users (id, name, email, role, password_hash, enrolled_pitch_hz, enrolled_dwell_ms, enrolled_flight_ms) VALUES (%s, %s, %s, %s, %s, %f, %f, %f) ON CONFLICT (email) DO NOTHING;",
				pgEscapeLiteral(u.ID), pgEscapeLiteral(u.Name), pgEscapeLiteral(u.Email),
				pgEscapeLiteral(u.Role), pgEscapeLiteral(u.PasswordHash),
				u.EnrolledPitchHz, u.EnrolledDwellMs, u.EnrolledFlightMs,
			)
			_ = pgExec(cfg, q)
		}(user)
	}

	tok, err := signAuthJWT(user)
	if err != nil {
		http.Error(w, `{"error":"token_signing_failed"}`, http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"token": tok,
		"user":  user,
	})
}

func meHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	registry.mu.RLock()
	user := registry.users[strings.ToLower(claims.Email)]
	registry.mu.RUnlock()
	if user == nil {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"user": claims,
		})
		return
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"user": user,
	})
}

func biometricsEnrollHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		FaceEmbedding []float64 `json:"face_embedding"`
		PitchHz       float64   `json:"pitch_hz"`
		DwellMs       float64   `json:"dwell_ms"`
		FlightMs      float64   `json:"flight_ms"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_json"}`, http.StatusBadRequest)
		return
	}

	registry.mu.Lock()
	user := registry.users[strings.ToLower(claims.Email)]
	if user != nil {
		if len(req.FaceEmbedding) > 0 {
			user.EnrolledFaceEmbedding = req.FaceEmbedding
		}
		if req.PitchHz > 0 {
			user.EnrolledPitchHz = req.PitchHz
		}
		if req.DwellMs > 0 {
			user.EnrolledDwellMs = req.DwellMs
		}
		if req.FlightMs > 0 {
			user.EnrolledFlightMs = req.FlightMs
		}
	}
	registry.mu.Unlock()

	cfg := resolvePGConfig()
	if cfg.Addr != "" && user != nil {
		go func(id string, pitch, dwell, flight float64) {
			q := fmt.Sprintf(
				"UPDATE users SET enrolled_pitch_hz = %f, enrolled_dwell_ms = %f, enrolled_flight_ms = %f WHERE id = %s;",
				pitch, dwell, flight, pgEscapeLiteral(id),
			)
			_ = pgExec(cfg, q)
		}(user.ID, user.EnrolledPitchHz, user.EnrolledDwellMs, user.EnrolledFlightMs)
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"status": "BIOMETRICS_ENROLLED",
		"user":   user,
	})
}

func examsHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	seedDefaultData()

	if r.Method == http.MethodGet {
		examID := r.URL.Query().Get("exam_id")
		registry.mu.RLock()
		defer registry.mu.RUnlock()
		if examID != "" {
			ex, ok := registry.exams[examID]
			if !ok {
				http.Error(w, `{"error":"exam_not_found"}`, http.StatusNotFound)
				return
			}
			json.NewEncoder(w).Encode(ex)
			return
		}
		list := make([]*ExamDefinition, 0, len(registry.exams))
		for _, ex := range registry.exams {
			list = append(list, ex)
		}
		json.NewEncoder(w).Encode(map[string]interface{}{"exams": list, "total": len(list)})
		return
	}

	if r.Method == http.MethodPost {
		if claims.Role != "PROCTOR" {
			http.Error(w, `{"error":"forbidden_proctor_required"}`, http.StatusForbidden)
			return
		}
		var req struct {
			ID          string            `json:"id"`
			Course      string            `json:"course"`
			Title       string            `json:"title"`
			DurationSec int               `json:"duration_sec"`
			Questions   []ExamQuestionDef `json:"questions"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, `{"error":"invalid_exam_payload"}`, http.StatusBadRequest)
			return
		}
		if strings.TrimSpace(req.Title) == "" || len(req.Questions) == 0 {
			http.Error(w, `{"error":"missing_title_or_questions"}`, http.StatusBadRequest)
			return
		}
		if req.ID == "" {
			req.ID = randomHexID("EXAM-", 3)
		}
		if req.DurationSec <= 0 {
			req.DurationSec = 3600
		}
		if req.Course == "" {
			req.Course = "General Examination"
		}
		ex := &ExamDefinition{
			ID:          req.ID,
			Course:      req.Course,
			Title:       req.Title,
			DurationSec: req.DurationSec,
			CreatedBy:   claims.Sub,
			Questions:   req.Questions,
			CreatedAtMs: time.Now().UnixMilli(),
		}
		registry.mu.Lock()
		registry.exams[ex.ID] = ex
		registry.mu.Unlock()

		cfg := resolvePGConfig()
		if cfg.Addr != "" {
			qBytes, _ := json.Marshal(ex.Questions)
			go func() {
				q := fmt.Sprintf(
					"INSERT INTO exams (id, course, title, duration_sec, created_by, questions_json) VALUES (%s, %s, %s, %d, %s, %s) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, questions_json = EXCLUDED.questions_json;",
					pgEscapeLiteral(ex.ID), pgEscapeLiteral(ex.Course), pgEscapeLiteral(ex.Title),
					ex.DurationSec, pgEscapeLiteral(ex.CreatedBy), pgEscapeLiteral(string(qBytes)),
				)
				_ = pgExec(cfg, q)
			}()
		}

		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(ex)
		return
	}

	http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
}

func examSubmitHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		SessionID string            `json:"session_id"`
		ExamID    string            `json:"exam_id"`
		Answers   map[string]string `json:"answers"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_submission"}`, http.StatusBadRequest)
		return
	}
	if req.SessionID == "" || req.ExamID == "" {
		http.Error(w, `{"error":"missing_session_or_exam_id"}`, http.StatusBadRequest)
		return
	}

	now := time.Now().UnixMilli()
	sub := &ExamSubmission{
		SubmissionID:  "SUB-" + req.SessionID,
		SessionID:     req.SessionID,
		ExamID:        req.ExamID,
		ExamineeID:    claims.Sub,
		ExamineeName:  claims.Name,
		Answers:       req.Answers,
		SubmittedAtMs: now,
	}

	registry.mu.Lock()
	registry.submissions[req.SessionID] = sub
	if s, ok := registry.sessions[req.SessionID]; ok {
		s.Status = "SUBMITTED"
	}
	// Gather peer free-text answers in the same exam for real cross-examinee collusion screening
	peerTexts := make(map[string]string)
	for _, s := range registry.submissions {
		if s.ExamID != req.ExamID {
			continue
		}
		var parts []string
		for qid, ans := range s.Answers {
			trimmed := strings.TrimSpace(ans)
			if trimmed != "" && !strings.HasPrefix(trimmed, "A. ") && !strings.HasPrefix(trimmed, "B. ") && !strings.HasPrefix(trimmed, "C. ") && !strings.HasPrefix(trimmed, "D. ") {
				parts = append(parts, qid+": "+trimmed)
			}
		}
		if len(parts) > 0 {
			peerTexts[s.ExamineeID] = strings.Join(parts, " ")
		}
	}
	registry.mu.Unlock()

	if len(peerTexts) >= 2 {
		go func(exID string, subs map[string]string) {
			body, _ := json.Marshal(map[string]interface{}{
				"question_id": exID,
				"submissions": subs,
			})
			resp, err := aiHTTPClient.Post(resolveNLPURL()+"/api/v1/nlp/analyze", "application/json", bytes.NewBuffer(body))
			if err == nil && resp != nil {
				resp.Body.Close()
			}
		}(req.ExamID, peerTexts)
	}

	cfg := resolvePGConfig()
	if cfg.Addr != "" {
		ansBytes, _ := json.Marshal(req.Answers)
		go func() {
			q := fmt.Sprintf(
				"UPDATE exam_sessions SET status = 'SUBMITTED', answers_json = %s, submitted_at = to_timestamp(%f), updated_at = NOW() WHERE session_id = %s;",
				pgEscapeLiteral(string(ansBytes)), float64(now)/1000.0, pgEscapeLiteral(req.SessionID),
			)
			_ = pgExec(cfg, q)
		}()
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":        "SUBMITTED",
		"submission_id": sub.SubmissionID,
		"submitted_at":  now,
		"peer_count":    len(peerTexts),
	})
}

func examSubmissionsHandler(w http.ResponseWriter, r *http.Request, _ *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	examID := r.URL.Query().Get("exam_id")

	registry.mu.RLock()
	subs := make([]*ExamSubmission, 0)
	combinedText := make(map[string]string)
	for _, s := range registry.submissions {
		if examID != "" && s.ExamID != examID {
			continue
		}
		subs = append(subs, s)
		var freeText []string
		for _, ans := range s.Answers {
			t := strings.TrimSpace(ans)
			if len(t) > 25 {
				freeText = append(freeText, t)
			}
		}
		if len(freeText) > 0 {
			combinedText[s.ExamineeID] = strings.Join(freeText, " ")
		}
	}
	registry.mu.RUnlock()

	json.NewEncoder(w).Encode(map[string]interface{}{
		"submissions":    subs,
		"combined_texts": combinedText,
		"total":          len(subs),
	})
}

func verifySessionHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")

	var req SessionVerificationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_json"}`, http.StatusBadRequest)
		return
	}
	if req.SessionID == "" {
		http.Error(w, `{"error":"missing_session_id"}`, http.StatusBadRequest)
		return
	}

	examineeID := claims.Sub
	if req.ExamineeID != "" && claims.Role == "PROCTOR" {
		examineeID = req.ExamineeID
	}

	if req.IsVM {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{
			"error":   "ACCESS_DENIED_VM_DETECTED",
			"message": "Examination policy strictly prohibits virtual machine hypervisors.",
		})
		return
	}

	name := claims.Name
	if req.ExamineeName != "" && claims.Role == "PROCTOR" {
		name = req.ExamineeName
	}
	if name == "" {
		name = fmt.Sprintf("Examinee %s", examineeID)
	}
	course := req.Course
	if course == "" {
		course = "CS-401 Distributed Systems"
	}
	examID := req.ExamID
	if examID == "" {
		examID = "EXAM-2026-FINAL"
	}

	sess := &ActiveSession{
		SessionID:    req.SessionID,
		ExamineeID:   examineeID,
		ExamineeName: name,
		Course:       course,
		ExamID:       examID,
		Status:       "ACTIVE",
		StartTimeMs:  time.Now().UnixMilli(),
		DeviceToken:  req.DeviceToken,
		IsVM:         false,
	}
	registry.mu.Lock()
	registry.sessions[req.SessionID] = sess
	registry.mu.Unlock()

	if rawSess, err := json.Marshal(sess); err == nil {
		go func(id string, body string) {
			_, _ = redisCommand(resolveRedisAddr(), "SET", "proctorguard:session_meta:"+id, body)
		}(req.SessionID, string(rawSess))
	}

	cfg := resolvePGConfig()
	if cfg.Addr != "" {
		go func(s *ActiveSession) {
			q := fmt.Sprintf(
				"INSERT INTO exam_sessions (session_id, exam_id, examinee_id, examinee_name, course, status, started_at, updated_at) VALUES (%s, %s, %s, %s, %s, 'ACTIVE', to_timestamp(%f), NOW()) ON CONFLICT (session_id) DO UPDATE SET status = 'ACTIVE', updated_at = NOW();",
				pgEscapeLiteral(s.SessionID), pgEscapeLiteral(s.ExamID), pgEscapeLiteral(s.ExamineeID),
				pgEscapeLiteral(s.ExamineeName), pgEscapeLiteral(s.Course), float64(s.StartTimeMs)/1000.0,
			)
			_ = pgExec(cfg, q)
		}(sess)
	}

	forwardToFusionPath("/api/v1/fusion/session/register", map[string]interface{}{
		"session_id":    sess.SessionID,
		"examinee_id":   sess.ExamineeID,
		"examinee_name": sess.ExamineeName,
		"course":        sess.Course,
	})

	rawPayload := fmt.Sprintf("%s:%s:%d", req.SessionID, examineeID, time.Now().Unix())
	hash := sha256.Sum256([]byte(rawPayload))
	sessionJWT := hex.EncodeToString(hash[:])

	lkKey := envOrDefault("LIVEKIT_API_KEY", "API_KEY_PROCTORGUARD")
	lkSecret := envOrDefault("LIVEKIT_API_SECRET", "SECRET_PROCTORGUARD_KEY_2026")
	livekitJWT := signLiveKitJWT(lkKey, lkSecret, examineeID, req.SessionID)

	json.NewEncoder(w).Encode(SessionVerificationResponse{
		Status:        "VERIFIED_SESSION_ACTIVE",
		LiveKitToken:  livekitJWT,
		KafkaStreamID: fmt.Sprintf("stream_%s", req.SessionID),
		MaxDurationMs: 10800000,
		IssuedAt:      time.Now().UnixMilli(),
		SessionJWT:    sessionJWT,
	})
}

func listSessionsHandler(w http.ResponseWriter, r *http.Request, _ *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")

	registry.mu.RLock()
	sessionsList := make([]*ActiveSession, 0, len(registry.sessions))
	for _, sess := range registry.sessions {
		sessionsList = append(sessionsList, sess)
	}
	registry.mu.RUnlock()

	json.NewEncoder(w).Encode(map[string]interface{}{
		"sessions": sessionsList,
		"total":    len(sessionsList),
	})
}

func telemetryEventHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")

	var evt TelemetryEventRequest
	if err := json.NewDecoder(r.Body).Decode(&evt); err != nil {
		http.Error(w, `{"error":"invalid_event_payload"}`, http.StatusBadRequest)
		return
	}
	if evt.SessionID == "" {
		http.Error(w, `{"error":"missing_session_id"}`, http.StatusBadRequest)
		return
	}

	if evt.TimestampMs == 0 {
		evt.TimestampMs = time.Now().UnixMilli()
	}

	weight := 0.35
	switch evt.Severity {
	case "CRITICAL":
		weight = 0.90
	case "HIGH":
		weight = 0.65
	case "MEDIUM":
		weight = 0.45
	case "LOW":
		weight = 0.20
	}

	examineeID := claims.Sub
	examineeName := claims.Name
	if claims.Role == "PROCTOR" && evt.ExamineeID != "" {
		examineeID = evt.ExamineeID
		if evt.ExamineeName != "" {
			examineeName = evt.ExamineeName
		}
	}

	forwardToFusion(map[string]interface{}{
		"session_id":    evt.SessionID,
		"examinee_id":   examineeID,
		"examinee_name": examineeName,
		"course":        evt.Course,
		"event_type":    evt.EventType,
		"weight":        weight,
		"description":   evt.Description,
		"timestamp_ms":  evt.TimestampMs,
	})

	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":      "EVENT_INGESTED",
		"session_id":  evt.SessionID,
		"event_type":  evt.EventType,
		"assigned_w":  weight,
		"recorded_at": evt.TimestampMs,
	})
}

func telemetryKeystrokeHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")

	var req KeystrokeTelemetryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_keystroke_payload"}`, http.StatusBadRequest)
		return
	}

	baselineDwell := req.BaselineDwellMs
	if baselineDwell <= 0 {
		baselineDwell = 110.0
	}
	baselineFlight := req.BaselineFlightMs
	if baselineFlight <= 0 {
		baselineFlight = 140.0
	}
	dwellDiff := math.Abs(req.AverageDwellMs-baselineDwell) / (baselineDwell + 1.0)
	flightDiff := math.Abs(req.AverageFlightMs-baselineFlight) / (baselineFlight + 1.0)
	keystrokeScore := math.Min(1.0, 0.6*dwellDiff+0.4*flightDiff)
	dwellDeviation := math.Abs(req.AverageDwellMs-baselineDwell) / baselineDwell
	isAnomalous := keystrokeScore > 0.65

	if isAnomalous {
		forwardToFusion(map[string]interface{}{
			"session_id":    req.SessionID,
			"examinee_id":   claims.Sub,
			"examinee_name": claims.Name,
			"event_type":    "KEY_ANOMALY",
			"weight":        0.50,
			"description":   fmt.Sprintf("Keystroke dynamics score %.2f exceeded 0.65 threshold", keystrokeScore),
			"timestamp_ms":  time.Now().UnixMilli(),
		})
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":          "KEYSTROKE_EVALUATED",
		"is_anomalous":    isAnomalous,
		"keystroke_score": round(keystrokeScore, 3),
		"dwell_deviation": round(dwellDeviation, 3),
	})
}

func examDraftHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodGet {
		sessionID := r.URL.Query().Get("session_id")
		if sessionID == "" {
			http.Error(w, `{"error":"missing_session_id"}`, http.StatusBadRequest)
			return
		}
		if claims.Role != "PROCTOR" && sessionID != "SESS-"+strings.TrimPrefix(claims.Sub, "EX-") {
			http.Error(w, `{"error":"forbidden_session_mismatch"}`, http.StatusForbidden)
			return
		}
		registry.mu.RLock()
		ans := registry.drafts[sessionID]
		registry.mu.RUnlock()
		if ans == nil {
			ans = map[string]string{}
		}
		json.NewEncoder(w).Encode(map[string]interface{}{
			"session_id": sessionID,
			"answers":    ans,
		})
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		SessionID string            `json:"session_id"`
		ExamID    string            `json:"exam_id"`
		Answers   map[string]string `json:"answers"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.SessionID == "" {
		http.Error(w, `{"error":"invalid_draft_payload"}`, http.StatusBadRequest)
		return
	}

	copyMap := make(map[string]string, len(req.Answers))
	for k, v := range req.Answers {
		copyMap[k] = v
	}
	registry.mu.Lock()
	registry.drafts[req.SessionID] = copyMap
	registry.mu.Unlock()

	ansBytes, _ := json.Marshal(req.Answers)
	if cfg := resolvePGConfig(); cfg.Addr != "" {
		go func(sessID, ans string) {
			q := fmt.Sprintf(
				"UPDATE exam_sessions SET answers_json = %s, updated_at = NOW() WHERE session_id = %s;",
				pgEscapeLiteral(ans), pgEscapeLiteral(sessID),
			)
			_ = pgExec(cfg, q)
		}(req.SessionID, string(ansBytes))
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":   "DRAFT_SAVED",
		"saved_at": time.Now().UnixMilli(),
	})
}

func livekitTokenHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	room := strings.TrimSpace(r.URL.Query().Get("room"))
	if room == "" {
		http.Error(w, `{"error":"missing_room"}`, http.StatusBadRequest)
		return
	}
	lkKey := envOrDefault("LIVEKIT_API_KEY", "API_KEY_PROCTORGUARD")
	lkSecret := envOrDefault("LIVEKIT_API_SECRET", "SECRET_PROCTORGUARD_KEY_2026")
	tok := signLiveKitJWT(lkKey, lkSecret, claims.Sub, room)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"room":          room,
		"livekit_token": tok,
	})
}

func appealsHandler(w http.ResponseWriter, r *http.Request, claims *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")

	if r.Method == http.MethodGet {
		sessionID := r.URL.Query().Get("session_id")
		registry.mu.RLock()
		filtered := make([]GrievanceAppeal, 0)
		for _, a := range registry.appeals {
			if claims.Role != "PROCTOR" && a.ExamineeID != claims.Sub {
				continue
			}
			if sessionID == "" || a.SessionID == sessionID {
				filtered = append(filtered, a)
			}
		}
		registry.mu.RUnlock()
		json.NewEncoder(w).Encode(map[string]interface{}{
			"appeals": filtered,
			"total":   len(filtered),
		})
		return
	}

	var appeal GrievanceAppeal
	if err := json.NewDecoder(r.Body).Decode(&appeal); err != nil {
		http.Error(w, `{"error":"invalid_appeal_payload"}`, http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(appeal.AppealText) == "" || appeal.SessionID == "" {
		http.Error(w, `{"error":"missing_appeal_fields"}`, http.StatusBadRequest)
		return
	}
	now := time.Now().UnixMilli()
	appeal.SubmittedAtMs = now
	if appeal.Status == "" {
		appeal.Status = "SUBMITTED"
	}
	if claims.Role != "PROCTOR" {
		appeal.ExamineeID = claims.Sub
		appeal.ExamineeName = claims.Name
	}
	if appeal.ReferenceID == "" {
		idSuffix := strings.TrimPrefix(appeal.ExamineeID, "EX-")
		if idSuffix == "" {
			idSuffix = "GEN"
		}
		appeal.ReferenceID = fmt.Sprintf("GRV-%s-%d", idSuffix, now%10000)
	}

	registry.mu.Lock()
	registry.appeals = append(registry.appeals, appeal)
	registry.mu.Unlock()

	if rawAppeal, err := json.Marshal(appeal); err == nil {
		go func(ref string, body string) {
			_, _ = redisCommand(resolveRedisAddr(), "SET", "proctorguard:appeal:"+ref, body)
		}(appeal.ReferenceID, string(rawAppeal))
	}

	cfg := resolvePGConfig()
	if cfg.Addr != "" {
		go func(a GrievanceAppeal) {
			q := fmt.Sprintf(
				"INSERT INTO appeals (reference_id, session_id, examinee_id, examinee_name, appeal_text, audit_hash_sha256, status, submitted_at) VALUES (%s, %s, %s, %s, %s, %s, %s, to_timestamp(%f)) ON CONFLICT (reference_id) DO NOTHING;",
				pgEscapeLiteral(a.ReferenceID), pgEscapeLiteral(a.SessionID), pgEscapeLiteral(a.ExamineeID),
				pgEscapeLiteral(a.ExamineeName), pgEscapeLiteral(a.AppealText), pgEscapeLiteral(a.AuditHashSHA),
				pgEscapeLiteral(a.Status), float64(a.SubmittedAtMs)/1000.0,
			)
			_ = pgExec(cfg, q)
		}(appeal)
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status": "APPEAL_RECORDED",
		"appeal": appeal,
	})
}

func resolveAppealHandler(w http.ResponseWriter, r *http.Request, _ *AuthClaims) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method_not_allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		ReferenceID string `json:"reference_id"`
		Status      string `json:"status"` // "APPROVED" | "DISMISSED"
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ReferenceID == "" {
		http.Error(w, `{"error":"invalid_resolve_payload"}`, http.StatusBadRequest)
		return
	}
	if req.Status != "APPROVED" && req.Status != "DISMISSED" {
		http.Error(w, `{"error":"invalid_appeal_status"}`, http.StatusBadRequest)
		return
	}

	var updated *GrievanceAppeal
	registry.mu.Lock()
	for i := range registry.appeals {
		if registry.appeals[i].ReferenceID == req.ReferenceID {
			registry.appeals[i].Status = req.Status
			cp := registry.appeals[i]
			updated = &cp
			break
		}
	}
	registry.mu.Unlock()

	if updated == nil {
		http.Error(w, `{"error":"appeal_not_found"}`, http.StatusNotFound)
		return
	}

	if cfg := resolvePGConfig(); cfg.Addr != "" {
		go func(ref, st string) {
			q := fmt.Sprintf("UPDATE appeals SET status = %s WHERE reference_id = %s;", pgEscapeLiteral(st), pgEscapeLiteral(ref))
			_ = pgExec(cfg, q)
		}(req.ReferenceID, req.Status)
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"status": "APPEAL_UPDATED",
		"appeal": updated,
	})
}

func proxyPostJSON(targetURL string) func(http.ResponseWriter, *http.Request, *AuthClaims) {
	return func(w http.ResponseWriter, r *http.Request, _ *AuthClaims) {
		w.Header().Set("Content-Type", "application/json")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, `{"error":"invalid_body"}`, http.StatusBadRequest)
			return
		}
		resp, err := aiHTTPClient.Post(targetURL, "application/json", bytes.NewReader(body))
		if err != nil {
			http.Error(w, `{"error":"upstream_ai_unavailable"}`, http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}
}

var (
	cachedFusionProxyOnce sync.Once
	cachedFusionProxy     *httputil.ReverseProxy
)

func getFusionProxy() *httputil.ReverseProxy {
	cachedFusionProxyOnce.Do(func() {
		target, _ := url.Parse(resolveFusionURL())
		proxy := httputil.NewSingleHostReverseProxy(target)
		proxy.Transport = sharedHTTPTransport
		proxy.FlushInterval = 50 * time.Millisecond
		origDirector := proxy.Director
		proxy.Director = func(req *http.Request) {
			origDirector(req)
			req.Host = target.Host
		}
		proxy.ModifyResponse = func(resp *http.Response) error {
			resp.Header.Del("Access-Control-Allow-Origin")
			return nil
		}
		cachedFusionProxy = proxy
	})
	return cachedFusionProxy
}

func fusionReverseProxyHandler() http.HandlerFunc {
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

		// Strict RBAC on Fusion proxy sub-routes
		p := r.URL.Path
		if (p == "/api/v1/fusion/intervene" || p == "/api/v1/fusion/states" || p == "/api/v1/fusion/bundles") && claims.Role != "PROCTOR" {
			w.Header().Set("Content-Type", "application/json")
			http.Error(w, `{"error":"forbidden_proctor_required"}`, http.StatusForbidden)
			return
		}

		getFusionProxy().ServeHTTP(w, r)
	}
}

func round(val float64, precision int) float64 {
	pow := math.Pow(10, float64(precision))
	return math.Round(val*pow) / pow
}

func gatewayRoutes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/auth/login", loginHandler)
	mux.HandleFunc("/api/v1/auth/register", registerHandler)
	mux.HandleFunc("/api/v1/auth/me", requireRole([]string{"EXAMINEE", "PROCTOR"}, meHandler))

	mux.HandleFunc("/api/v1/biometrics/enroll", requireRole([]string{"EXAMINEE", "PROCTOR"}, biometricsEnrollHandler))
	mux.HandleFunc("/api/v1/exams", requireRole([]string{"EXAMINEE", "PROCTOR"}, examsHandler))
	mux.HandleFunc("/api/v1/exam/draft", requireRole([]string{"EXAMINEE", "PROCTOR"}, examDraftHandler))
	mux.HandleFunc("/api/v1/exam/submit", requireRole([]string{"EXAMINEE", "PROCTOR"}, examSubmitHandler))
	mux.HandleFunc("/api/v1/exam/submissions", requireRole([]string{"PROCTOR"}, examSubmissionsHandler))

	mux.HandleFunc("/api/v1/session/verify", requireRole([]string{"EXAMINEE", "PROCTOR"}, verifySessionHandler))
	mux.HandleFunc("/api/v1/sessions", requireRole([]string{"PROCTOR"}, listSessionsHandler))
	mux.HandleFunc("/api/v1/telemetry/event", requireRole([]string{"EXAMINEE", "PROCTOR"}, telemetryEventHandler))
	mux.HandleFunc("/api/v1/telemetry/keystroke", requireRole([]string{"EXAMINEE", "PROCTOR"}, telemetryKeystrokeHandler))
	mux.HandleFunc("/api/v1/appeals", requireRole([]string{"EXAMINEE", "PROCTOR"}, appealsHandler))
	mux.HandleFunc("/api/v1/appeals/resolve", requireRole([]string{"PROCTOR"}, resolveAppealHandler))
	mux.HandleFunc("/api/v1/livekit/token", requireRole([]string{"PROCTOR"}, livekitTokenHandler))

	mux.HandleFunc("/api/v1/ai/vision/process", requireRole([]string{"EXAMINEE", "PROCTOR"}, proxyPostJSON(resolveVisionURL()+"/api/v1/vision/process")))
	mux.HandleFunc("/api/v1/ai/audio/process", requireRole([]string{"EXAMINEE", "PROCTOR"}, proxyPostJSON(resolveAudioURL()+"/api/v1/audio/process")))
	mux.HandleFunc("/api/v1/ai/nlp/analyze", requireRole([]string{"PROCTOR"}, proxyPostJSON(resolveNLPURL()+"/api/v1/nlp/analyze")))
	mux.HandleFunc("/api/v1/fusion/", fusionReverseProxyHandler())

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		enableCORS(w)
		w.Header().Set("Content-Type", "application/json")
		resp, err := redisCommand(resolveRedisAddr(), "PING")
		redisOK := err == nil && strings.Contains(resp, "PONG")
		lkURL := strings.TrimRight(envOrDefault("LIVEKIT_URL", "http://127.0.0.1:7880"), "/")
		lkOK := false
		if lkResp, lkErr := fusionHTTPClient.Get(lkURL + "/"); lkErr == nil && lkResp != nil {
			lkOK = lkResp.StatusCode == http.StatusOK
			lkResp.Body.Close()
		}
		pgOK := pgExec(resolvePGConfig(), "SELECT 1;") == nil
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":             "healthy",
			"service":            "api-gateway",
			"redis_connected":    redisOK,
			"livekit_connected":  lkOK,
			"postgres_connected": pgOK,
		})
	})
	return mux
}

func validateProductionSecrets() error {
	if strings.ToLower(os.Getenv("PROCTORGUARD_ENV")) != "production" {
		return nil
	}
	required := []string{"AUTH_JWT_SECRET", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"}
	var missing []string
	for _, key := range required {
		if strings.TrimSpace(os.Getenv(key)) == "" {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("missing required production secrets: %s", strings.Join(missing, ", "))
	}
	return nil
}

func main() {
	if err := validateProductionSecrets(); err != nil {
		log.Fatalf("[API Gateway] %v", err)
	}
	seedDefaultData()
	hydrateRegistryFromPostgres()

	log.Println("[API Gateway] Listening on :8080 (Auth, Exams, Proxy & Session Management)...")
	if err := http.ListenAndServe(":8080", gatewayRoutes()); err != nil {
		log.Fatalf("Gateway server failed: %v", err)
	}
}
