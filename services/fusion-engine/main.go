package main

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type AnomalyEvent struct {
	SessionID    string  `json:"session_id"`
	ExamineeID   string  `json:"examinee_id"`
	ExamineeName string  `json:"examinee_name,omitempty"`
	Course       string  `json:"course,omitempty"`
	EventType    string  `json:"event_type"` // FACE_MISSING, FACE_MISMATCH, MULTIPLE_FACES, GAZE_STRAY, AUDIO_WHISPER, SECOND_SPEAKER, KEY_ANOMALY, COLLUSION_PAIR, VM_DETECTED, PROCESS_BLACKLISTED
	Weight       float64 `json:"weight"`
	Description  string  `json:"description,omitempty"`
	TimestampMs  int64   `json:"timestamp_ms"`
}

type SessionRegisterRequest struct {
	SessionID    string `json:"session_id"`
	ExamineeID   string `json:"examinee_id"`
	ExamineeName string `json:"examinee_name"`
	Course       string `json:"course"`
}

type Intervention struct {
	Action      string `json:"action"` // "WARN", "PAUSE", "TERMINATE"
	Reason      string `json:"reason"`
	ExaminerID  string `json:"examiner_id"`
	TimestampMs int64  `json:"timestamp_ms"`
}

type AnomalyState struct {
	SessionID     string         `json:"session_id"`
	ExamineeID    string         `json:"examinee_id"`
	ExamineeName  string         `json:"examinee_name"`
	Course        string         `json:"course"`
	Events        []AnomalyEvent `json:"events"`
	RiskScore     float64        `json:"risk_score"`
	ThreatStatus  string         `json:"threat_status"` // "CLEAR", "SUSPICIOUS", "CRITICAL"
	LastUpdateMs  int64          `json:"last_update_ms"`
	Interventions []Intervention `json:"interventions"`
}

type EvidenceBundle struct {
	BundleID            string         `json:"bundle_id"`
	SessionID           string         `json:"session_id"`
	ExamineeID          string         `json:"examinee_id"`
	ExamineeName        string         `json:"examinee_name"`
	IntegrityHashSHA256 string         `json:"integrity_hash_sha256"`
	RiskScore           float64        `json:"risk_score"`
	ThreatStatus        string         `json:"threat_status"`
	GeneratedAtMs       int64          `json:"generated_at_ms"`
	TotalEvents         int            `json:"total_events"`
	ObjectStorageKey    string         `json:"object_storage_key,omitempty"`
	Events              []AnomalyEvent `json:"events"`
	Interventions       []Intervention `json:"interventions"`
}

type FusionEngine struct {
	mu               sync.RWMutex
	decayLambda      float64 // Temporal decay factor: 0.00005 per ms (half-life ~13.86s)
	activeStates     map[string]*AnomalyState
	archivedBundles  map[string][]*EvidenceBundle
	lastAutoBundleMs map[string]int64
	subscribers      map[chan *AnomalyState]bool
	redisAddr        string
	minioEndpoint    string
	minioAccessKey   string
	minioSecretKey   string
	minioBucket      string
	timescaleCfg     timescaleConfig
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
	feRedisPoolMu sync.Mutex
	feRedisConns  = make(map[string][]net.Conn)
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
		feRedisPoolMu.Lock()
		if list := feRedisConns[addr]; len(list) > 0 {
			conn = list[len(list)-1]
			feRedisConns[addr] = list[:len(list)-1]
			reused = true
		}
		feRedisPoolMu.Unlock()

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
		feRedisPoolMu.Lock()
		if len(feRedisConns[addr]) < 8 {
			feRedisConns[addr] = append(feRedisConns[addr], conn)
			feRedisPoolMu.Unlock()
		} else {
			feRedisPoolMu.Unlock()
			conn.Close()
		}
		return strings.TrimSpace(line), nil
	}
	return "", fmt.Errorf("redis command failed after retry")
}

func (fe *FusionEngine) persistSnapshotAsync(snapshot *AnomalyState) {
	if fe.redisAddr == "" {
		return
	}
	payload, err := json.Marshal(snapshot)
	if err != nil {
		return
	}
	go func() {
		_, _ = redisCommand(fe.redisAddr, "SET", "proctorguard:session:"+snapshot.SessionID, string(payload))
		_, _ = redisCommand(fe.redisAddr, "PUBLISH", "proctorguard:anomalies", string(payload))
	}()
}

var minioHTTPClient = &http.Client{
	Timeout: 800 * time.Millisecond,
	Transport: &http.Transport{
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	},
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(data))
	return mac.Sum(nil)
}

func minioSignedPut(endpoint, accessKey, secretKey, objectPath string, body []byte, contentType string) int {
	parsed, err := url.Parse(strings.TrimRight(endpoint, "/") + objectPath)
	if err != nil {
		return 0
	}
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	payloadSum := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payloadSum[:])

	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n", parsed.Host, payloadHash, amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonicalRequest := fmt.Sprintf("PUT\n%s\n\n%s\n%s\n%s", parsed.Path, canonicalHeaders, signedHeaders, payloadHash)
	reqSum := sha256.Sum256([]byte(canonicalRequest))
	credentialScope := fmt.Sprintf("%s/us-east-1/s3/aws4_request", dateStamp)
	stringToSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%s", amzDate, credentialScope, hex.EncodeToString(reqSum[:]))

	kDate := hmacSHA256([]byte("AWS4"+secretKey), dateStamp)
	kRegion := hmacSHA256(kDate, "us-east-1")
	kService := hmacSHA256(kRegion, "s3")
	kSigning := hmacSHA256(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", accessKey, credentialScope, signedHeaders, signature)
	req, err := http.NewRequest(http.MethodPut, parsed.String(), bytes.NewReader(body))
	if err != nil {
		return 0
	}
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadHash)
	req.Header.Set("Authorization", authHeader)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := minioHTTPClient.Do(req)
	if err != nil || resp == nil {
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (fe *FusionEngine) archiveBundleToMinio(bundle *EvidenceBundle) {
	if fe.minioEndpoint == "" || bundle == nil {
		return
	}
	payload, err := json.Marshal(bundle)
	if err != nil {
		return
	}
	go func() {
		_ = minioSignedPut(fe.minioEndpoint, fe.minioAccessKey, fe.minioSecretKey, "/"+fe.minioBucket, nil, "")
		_ = minioSignedPut(fe.minioEndpoint, fe.minioAccessKey, fe.minioSecretKey, "/"+fe.minioBucket+"/"+bundle.ObjectStorageKey, payload, "application/json")
	}()
}

func (fe *FusionEngine) persistEventToTimescaleAsync(ev AnomalyEvent, riskScore float64, threatStatus string) {
	if fe.timescaleCfg.Addr == "" {
		return
	}
	sql := fmt.Sprintf(
		"INSERT INTO audit_events (ts, session_id, examinee_id, event_type, weight, risk_score, threat_status, description) VALUES (to_timestamp(%f), %s, %s, %s, %f, %f, %s, %s);",
		float64(ev.TimestampMs)/1000.0,
		pgEscapeLiteral(ev.SessionID),
		pgEscapeLiteral(ev.ExamineeID),
		pgEscapeLiteral(ev.EventType),
		ev.Weight,
		riskScore,
		pgEscapeLiteral(threatStatus),
		pgEscapeLiteral(ev.Description),
	)
	go func() {
		_ = timescaleExec(fe.timescaleCfg, sql)
	}()
}

func (fe *FusionEngine) persistInterventionToTimescaleAsync(sessionID string, inv Intervention) {
	if fe.timescaleCfg.Addr == "" {
		return
	}
	sql := fmt.Sprintf(
		"INSERT INTO interventions (ts, session_id, action, reason, examiner_id) VALUES (to_timestamp(%f), %s, %s, %s, %s);",
		float64(inv.TimestampMs)/1000.0,
		pgEscapeLiteral(sessionID),
		pgEscapeLiteral(inv.Action),
		pgEscapeLiteral(inv.Reason),
		pgEscapeLiteral(inv.ExaminerID),
	)
	go func() {
		_ = timescaleExec(fe.timescaleCfg, sql)
	}()
}

func (fe *FusionEngine) persistBundleToTimescaleAsync(bundle *EvidenceBundle) {
	if fe.timescaleCfg.Addr == "" || bundle == nil {
		return
	}
	sql := fmt.Sprintf(
		"INSERT INTO evidence_bundles (bundle_id, session_id, examinee_id, integrity_hash_sha256, risk_score, threat_status, total_events, minio_object_key, generated_at) VALUES (%s, %s, %s, %s, %f, %s, %d, %s, to_timestamp(%f)) ON CONFLICT (bundle_id) DO NOTHING;",
		pgEscapeLiteral(bundle.BundleID),
		pgEscapeLiteral(bundle.SessionID),
		pgEscapeLiteral(bundle.ExamineeID),
		pgEscapeLiteral(bundle.IntegrityHashSHA256),
		bundle.RiskScore,
		pgEscapeLiteral(bundle.ThreatStatus),
		bundle.TotalEvents,
		pgEscapeLiteral(bundle.ObjectStorageKey),
		float64(bundle.GeneratedAtMs)/1000.0,
	)
	go func() {
		_ = timescaleExec(fe.timescaleCfg, sql)
	}()
}

func (fe *FusionEngine) hydrateFromTimescale() {
	if fe.timescaleCfg.Addr == "" {
		return
	}
	sessRows, err := timescaleQuery(
		fe.timescaleCfg,
		"SELECT session_id, examinee_id, examinee_name, course, risk_score, threat_status, CAST(EXTRACT(EPOCH FROM updated_at)*1000 AS BIGINT) FROM exam_sessions ORDER BY updated_at DESC LIMIT 200;",
	)
	if err != nil {
		return
	}

	fe.mu.Lock()
	defer fe.mu.Unlock()
	for _, r := range sessRows {
		if len(r) < 7 || r[0] == "" {
			continue
		}
		riskScore, _ := strconv.ParseFloat(r[4], 64)
		lastMs, _ := strconv.ParseInt(r[6], 10, 64)
		fe.activeStates[r[0]] = &AnomalyState{
			SessionID:     r[0],
			ExamineeID:    r[1],
			ExamineeName:  r[2],
			Course:        r[3],
			Events:        make([]AnomalyEvent, 0),
			RiskScore:     riskScore,
			ThreatStatus:  r[5],
			LastUpdateMs:  lastMs,
			Interventions: make([]Intervention, 0),
		}
	}

	evRows, err := timescaleQuery(
		fe.timescaleCfg,
		"SELECT session_id, examinee_id, event_type, weight, COALESCE(description,''), CAST(EXTRACT(EPOCH FROM ts)*1000 AS BIGINT) FROM audit_events ORDER BY ts ASC LIMIT 1000;",
	)
	if err == nil {
		for _, r := range evRows {
			if len(r) < 6 {
				continue
			}
			st, ok := fe.activeStates[r[0]]
			if !ok {
				continue
			}
			w, _ := strconv.ParseFloat(r[3], 64)
			tsMs, _ := strconv.ParseInt(r[5], 10, 64)
			st.Events = append(st.Events, AnomalyEvent{
				SessionID:   r[0],
				ExamineeID:  r[1],
				EventType:   r[2],
				Weight:      w,
				Description: r[4],
				TimestampMs: tsMs,
			})
		}
	}

	invRows, err := timescaleQuery(
		fe.timescaleCfg,
		"SELECT session_id, action, COALESCE(reason,''), COALESCE(examiner_id,''), CAST(EXTRACT(EPOCH FROM ts)*1000 AS BIGINT) FROM interventions ORDER BY ts ASC LIMIT 500;",
	)
	if err == nil {
		for _, r := range invRows {
			if len(r) < 5 {
				continue
			}
			st, ok := fe.activeStates[r[0]]
			if !ok {
				continue
			}
			tsMs, _ := strconv.ParseInt(r[4], 10, 64)
			st.Interventions = append(st.Interventions, Intervention{
				Action:      r[1],
				Reason:      r[2],
				ExaminerID:  r[3],
				TimestampMs: tsMs,
			})
		}
	}
}

func NewFusionEngine() *FusionEngine {
	fe := &FusionEngine{
		decayLambda:      0.00005,
		activeStates:     make(map[string]*AnomalyState),
		archivedBundles:  make(map[string][]*EvidenceBundle),
		lastAutoBundleMs: make(map[string]int64),
		subscribers:      make(map[chan *AnomalyState]bool),
		redisAddr:        resolveRedisAddr(),
		minioEndpoint:    envOrDefault("MINIO_ENDPOINT", "http://127.0.0.1:9000"),
		minioAccessKey:   envOrDefault("MINIO_ACCESS_KEY", "minio_admin"),
		minioSecretKey:   envOrDefault("MINIO_SECRET_KEY", "minio_secure_pass"),
		minioBucket:      envOrDefault("MINIO_BUCKET", "proctorguard-evidence"),
		timescaleCfg:     resolveTimescaleConfig(),
	}

	fe.hydrateFromTimescale()
	return fe
}

func cloneState(s *AnomalyState) *AnomalyState {
	eventsCopy := make([]AnomalyEvent, len(s.Events))
	copy(eventsCopy, s.Events)
	interventionsCopy := make([]Intervention, len(s.Interventions))
	copy(interventionsCopy, s.Interventions)
	return &AnomalyState{
		SessionID:     s.SessionID,
		ExamineeID:    s.ExamineeID,
		ExamineeName:  s.ExamineeName,
		Course:        s.Course,
		Events:        eventsCopy,
		RiskScore:     s.RiskScore,
		ThreatStatus:  s.ThreatStatus,
		LastUpdateMs:  s.LastUpdateMs,
		Interventions: interventionsCopy,
	}
}

func (fe *FusionEngine) persistSessionToTimescaleAsync(state *AnomalyState) {
	if fe.timescaleCfg.Addr == "" || state == nil {
		return
	}
	sql := fmt.Sprintf(
		"INSERT INTO exam_sessions (session_id, exam_id, examinee_id, examinee_name, course, status, risk_score, threat_status, updated_at) VALUES (%s, 'EXAM-2026-FINAL', %s, %s, %s, 'ACTIVE', %f, %s, to_timestamp(%f)) ON CONFLICT (session_id) DO UPDATE SET examinee_name = EXCLUDED.examinee_name, course = EXCLUDED.course, risk_score = EXCLUDED.risk_score, threat_status = EXCLUDED.threat_status, updated_at = EXCLUDED.updated_at;",
		pgEscapeLiteral(state.SessionID),
		pgEscapeLiteral(state.ExamineeID),
		pgEscapeLiteral(state.ExamineeName),
		pgEscapeLiteral(state.Course),
		state.RiskScore,
		pgEscapeLiteral(state.ThreatStatus),
		float64(state.LastUpdateMs)/1000.0,
	)
	go func() {
		_ = timescaleExec(fe.timescaleCfg, sql)
	}()
}

func (fe *FusionEngine) RegisterSession(req SessionRegisterRequest) *AnomalyState {
	fe.mu.Lock()
	defer fe.mu.Unlock()

	state, exists := fe.activeStates[req.SessionID]
	name := req.ExamineeName
	if name == "" {
		name = fmt.Sprintf("Examinee %s", req.ExamineeID)
	}
	course := req.Course
	if course == "" {
		course = "CS-401 Distributed Systems"
	}

	if !exists {
		state = &AnomalyState{
			SessionID:     req.SessionID,
			ExamineeID:    req.ExamineeID,
			ExamineeName:  name,
			Course:        course,
			Events:        make([]AnomalyEvent, 0),
			RiskScore:     0.0,
			ThreatStatus:  "CLEAR",
			LastUpdateMs:  time.Now().UnixMilli(),
			Interventions: make([]Intervention, 0),
		}
		fe.activeStates[req.SessionID] = state
	} else {
		if req.ExamineeName != "" {
			state.ExamineeName = req.ExamineeName
		}
		if req.Course != "" {
			state.Course = req.Course
		}
	}

	snapshot := cloneState(state)
	fe.broadcastLocked(snapshot)
	fe.persistSnapshotAsync(snapshot)
	fe.persistSessionToTimescaleAsync(snapshot)
	return snapshot
}

func (fe *FusionEngine) broadcastLocked(snapshot *AnomalyState) {
	for ch := range fe.subscribers {
		select {
		case ch <- snapshot:
		default:
		}
	}
}

func (fe *FusionEngine) IngestEvent(event AnomalyEvent) *AnomalyState {
	fe.mu.Lock()
	defer fe.mu.Unlock()

	state, exists := fe.activeStates[event.SessionID]
	if !exists {
		name := event.ExamineeName
		if name == "" {
			if event.ExamineeID == "EX-9042" {
				name = "Alex Rivera"
			} else {
				name = fmt.Sprintf("Examinee %s", event.ExamineeID)
			}
		}
		course := event.Course
		if course == "" {
			course = "CS-401 Distributed Systems"
		}
		state = &AnomalyState{
			SessionID:     event.SessionID,
			ExamineeID:    event.ExamineeID,
			ExamineeName:  name,
			Course:        course,
			Events:        make([]AnomalyEvent, 0),
			Interventions: make([]Intervention, 0),
		}
		fe.activeStates[event.SessionID] = state
	} else {
		if event.ExamineeName != "" {
			state.ExamineeName = event.ExamineeName
		}
		if event.Course != "" {
			state.Course = event.Course
		}
	}

	state.Events = append(state.Events, event)
	if len(state.Events) > 250 {
		state.Events = state.Events[len(state.Events)-250:]
	}
	now := time.Now().UnixMilli()

	// Compute decay weighted risk score R(t) = sum(w_i * e^(-lambda * dt))
	var cumulativeRisk float64 = 0.0
	for _, ev := range state.Events {
		dt := float64(now - ev.TimestampMs)
		if dt < 0 {
			dt = 0
		}
		decay := math.Exp(-fe.decayLambda * dt)
		cumulativeRisk += ev.Weight * decay
	}

	// Normalize risk score to 0.0 - 1.0 (clamped) with beta = 3.0
	state.RiskScore = math.Min(1.0, math.Round((cumulativeRisk/3.0)*10000)/10000)
	state.LastUpdateMs = now

	if state.RiskScore >= 0.70 {
		state.ThreatStatus = "CRITICAL"
	} else if state.RiskScore >= 0.35 {
		state.ThreatStatus = "SUSPICIOUS"
	} else {
		state.ThreatStatus = "CLEAR"
	}

	snapshot := cloneState(state)

	var autoBundle *EvidenceBundle
	if snapshot.ThreatStatus == "CRITICAL" {
		if fe.lastAutoBundleMs == nil {
			fe.lastAutoBundleMs = make(map[string]int64)
		}
		if now-fe.lastAutoBundleMs[snapshot.SessionID] >= 10000 {
			fe.lastAutoBundleMs[snapshot.SessionID] = now
			autoBundle = buildEvidenceBundle(snapshot, now)
			fe.recordArchivedBundleLocked(autoBundle)
		}
	}

	// Broadcast snapshot to SSE listeners asynchronously
	fe.broadcastLocked(snapshot)
	fe.persistSnapshotAsync(snapshot)
	fe.persistEventToTimescaleAsync(event, snapshot.RiskScore, snapshot.ThreatStatus)
	if autoBundle != nil {
		fe.archiveBundleToMinio(autoBundle)
		fe.persistBundleToTimescaleAsync(autoBundle)
	}

	return snapshot
}

func (fe *FusionEngine) recordArchivedBundleLocked(bundle *EvidenceBundle) {
	if bundle == nil {
		return
	}
	if fe.archivedBundles == nil {
		fe.archivedBundles = make(map[string][]*EvidenceBundle)
	}
	list := append(fe.archivedBundles[bundle.SessionID], bundle)
	if len(list) > 25 {
		list = list[len(list)-25:]
	}
	fe.archivedBundles[bundle.SessionID] = list
}

func buildEvidenceBundle(snapshot *AnomalyState, nowMs int64) *EvidenceBundle {
	bundleID := fmt.Sprintf("EVD-%s-%d", snapshot.SessionID, nowMs%100000)
	bundle := &EvidenceBundle{
		BundleID:         bundleID,
		SessionID:        snapshot.SessionID,
		ExamineeID:       snapshot.ExamineeID,
		ExamineeName:     snapshot.ExamineeName,
		RiskScore:        snapshot.RiskScore,
		ThreatStatus:     snapshot.ThreatStatus,
		GeneratedAtMs:    nowMs,
		TotalEvents:      len(snapshot.Events),
		ObjectStorageKey: fmt.Sprintf("bundles/%s.json", bundleID),
		Events:           snapshot.Events,
		Interventions:    snapshot.Interventions,
	}
	canonicalBytes, err := json.Marshal(bundle)
	if err != nil {
		canonicalBytes = []byte(fmt.Sprintf("%s:%s:%.4f:%d:%d", snapshot.SessionID, snapshot.ExamineeID, snapshot.RiskScore, len(snapshot.Events), nowMs))
	}
	sum := sha256.Sum256(canonicalBytes)
	bundle.IntegrityHashSHA256 = hex.EncodeToString(sum[:])
	return bundle
}

func (fe *FusionEngine) GenerateEvidenceBundle(sessionID string) (*EvidenceBundle, error) {
	fe.mu.Lock()
	state, exists := fe.activeStates[sessionID]
	if !exists {
		fe.mu.Unlock()
		return nil, fmt.Errorf("session not found")
	}

	snapshot := cloneState(state)
	now := time.Now().UnixMilli()
	bundle := buildEvidenceBundle(snapshot, now)
	fe.recordArchivedBundleLocked(bundle)
	fe.mu.Unlock()

	fe.archiveBundleToMinio(bundle)
	fe.persistBundleToTimescaleAsync(bundle)
	return bundle, nil
}

func enableCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With")
}

func (fe *FusionEngine) handleSessionRegister(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	var req SessionRegisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_session_payload"}`, http.StatusBadRequest)
		return
	}
	if req.SessionID == "" || req.ExamineeID == "" {
		http.Error(w, `{"error":"missing_session_or_examinee_id"}`, http.StatusBadRequest)
		return
	}
	snapshot := fe.RegisterSession(req)
	json.NewEncoder(w).Encode(snapshot)
}

func (fe *FusionEngine) handleIngest(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	var ev AnomalyEvent
	if err := json.NewDecoder(r.Body).Decode(&ev); err != nil {
		http.Error(w, `{"error":"invalid_payload"}`, http.StatusBadRequest)
		return
	}

	if ev.TimestampMs == 0 {
		ev.TimestampMs = time.Now().UnixMilli()
	}

	updatedState := fe.IngestEvent(ev)
	json.NewEncoder(w).Encode(updatedState)
}

func (fe *FusionEngine) handleState(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	sessionID := r.URL.Query().Get("session_id")
	fe.mu.RLock()
	state, exists := fe.activeStates[sessionID]
	var snapshot *AnomalyState
	if exists {
		snapshot = cloneState(state)
	}
	fe.mu.RUnlock()

	if !exists {
		http.Error(w, `{"error":"session_not_found"}`, http.StatusNotFound)
		return
	}

	json.NewEncoder(w).Encode(snapshot)
}

func (fe *FusionEngine) handleStates(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	fe.mu.RLock()
	statesList := make([]*AnomalyState, 0, len(fe.activeStates))
	for _, s := range fe.activeStates {
		statesList = append(statesList, cloneState(s))
	}
	fe.mu.RUnlock()

	json.NewEncoder(w).Encode(map[string]interface{}{
		"states": statesList,
		"total":  len(statesList),
	})
}

func (fe *FusionEngine) handleEvidence(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	sessionID := r.URL.Query().Get("session_id")
	if sessionID == "" {
		http.Error(w, `{"error":"missing_session_id"}`, http.StatusBadRequest)
		return
	}

	bundle, err := fe.GenerateEvidenceBundle(sessionID)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	json.NewEncoder(w).Encode(bundle)
}

func (fe *FusionEngine) handleIntervene(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	var req struct {
		SessionID  string `json:"session_id"`
		Action     string `json:"action"`
		Reason     string `json:"reason"`
		ExaminerID string `json:"examiner_id"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid_intervention_payload"}`, http.StatusBadRequest)
		return
	}
	if req.Action != "WARN" && req.Action != "PAUSE" && req.Action != "TERMINATE" {
		http.Error(w, `{"error":"invalid_intervention_action"}`, http.StatusBadRequest)
		return
	}

	fe.mu.Lock()
	state, exists := fe.activeStates[req.SessionID]
	if !exists {
		fe.mu.Unlock()
		http.Error(w, `{"error":"session_not_found"}`, http.StatusNotFound)
		return
	}

	intervention := Intervention{
		Action:      req.Action,
		Reason:      req.Reason,
		ExaminerID:  req.ExaminerID,
		TimestampMs: time.Now().UnixMilli(),
	}
	state.Interventions = append(state.Interventions, intervention)
	snapshot := cloneState(state)
	fe.broadcastLocked(snapshot)
	fe.mu.Unlock()
	fe.persistSnapshotAsync(snapshot)
	fe.persistInterventionToTimescaleAsync(req.SessionID, intervention)

	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":       "INTERVENTION_RECORDED",
		"session_id":   req.SessionID,
		"intervention": intervention,
	})
}

func (fe *FusionEngine) handleStream(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}

	ch := make(chan *AnomalyState, 10)
	fe.mu.Lock()
	fe.subscribers[ch] = true
	fe.mu.Unlock()

	defer func() {
		fe.mu.Lock()
		delete(fe.subscribers, ch)
		fe.mu.Unlock()
		close(ch)
	}()

	// Send initial heartbeat
	fmt.Fprintf(w, "data: {\"type\":\"CONNECTED\",\"timestamp\":%d}\n\n", time.Now().UnixMilli())
	flusher.Flush()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case state := <-ch:
			data, _ := json.Marshal(state)
			fmt.Fprintf(w, "data: %s\n\n", string(data))
			flusher.Flush()
		}
	}
}

func (fe *FusionEngine) handleHealthz(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	w.Header().Set("Content-Type", "application/json")
	resp, err := redisCommand(fe.redisAddr, "PING")
	redisOK := err == nil && strings.Contains(resp, "PONG")
	minioOK := false
	if mResp, mErr := minioHTTPClient.Get(strings.TrimRight(fe.minioEndpoint, "/") + "/minio/health/live"); mErr == nil && mResp != nil {
		minioOK = mResp.StatusCode == http.StatusOK
		mResp.Body.Close()
	}
	timescaleOK := timescaleExec(fe.timescaleCfg, "SELECT 1;") == nil
	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":              "healthy",
		"service":             "fusion-engine",
		"redis_connected":     redisOK,
		"minio_connected":     minioOK,
		"timescale_connected": timescaleOK,
	})
}

func (fe *FusionEngine) handleBundles(w http.ResponseWriter, r *http.Request) {
	enableCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	sessionID := r.URL.Query().Get("session_id")

	fe.mu.RLock()
	bundles := make([]*EvidenceBundle, 0)
	if sessionID != "" {
		bundles = append(bundles, fe.archivedBundles[sessionID]...)
	} else {
		for _, list := range fe.archivedBundles {
			bundles = append(bundles, list...)
		}
	}
	fe.mu.RUnlock()

	if len(bundles) == 0 && fe.timescaleCfg.Addr != "" {
		query := "SELECT bundle_id, session_id, examinee_id, integrity_hash_sha256, risk_score, threat_status, total_events, COALESCE(minio_object_key,''), CAST(EXTRACT(EPOCH FROM generated_at)*1000 AS BIGINT) FROM evidence_bundles"
		if sessionID != "" {
			query += " WHERE session_id = " + pgEscapeLiteral(sessionID)
		}
		query += " ORDER BY generated_at DESC LIMIT 100;"
		if rows, err := timescaleQuery(fe.timescaleCfg, query); err == nil {
			for _, row := range rows {
				if len(row) < 9 {
					continue
				}
				rs, _ := strconv.ParseFloat(row[4], 64)
				tot, _ := strconv.Atoi(row[6])
				genMs, _ := strconv.ParseInt(row[8], 10, 64)
				bundles = append(bundles, &EvidenceBundle{
					BundleID:            row[0],
					SessionID:           row[1],
					ExamineeID:          row[2],
					IntegrityHashSHA256: row[3],
					RiskScore:           rs,
					ThreatStatus:        row[5],
					TotalEvents:         tot,
					ObjectStorageKey:    row[7],
					GeneratedAtMs:       genMs,
				})
			}
		}
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"bundles": bundles,
		"total":   len(bundles),
	})
}

func (fe *FusionEngine) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/fusion/session/register", fe.handleSessionRegister)
	mux.HandleFunc("/api/v1/fusion/ingest", fe.handleIngest)
	mux.HandleFunc("/api/v1/fusion/state", fe.handleState)
	mux.HandleFunc("/api/v1/fusion/states", fe.handleStates)
	mux.HandleFunc("/api/v1/fusion/evidence", fe.handleEvidence)
	mux.HandleFunc("/api/v1/fusion/bundles", fe.handleBundles)
	mux.HandleFunc("/api/v1/fusion/intervene", fe.handleIntervene)
	mux.HandleFunc("/api/v1/fusion/stream", fe.handleStream)
	mux.HandleFunc("/healthz", fe.handleHealthz)
	return mux
}

func validateProductionSecrets() error {
	if strings.ToLower(os.Getenv("PROCTORGUARD_ENV")) != "production" {
		return nil
	}
	required := []string{"MINIO_ACCESS_KEY", "MINIO_SECRET_KEY", "TIMESCALE_PASSWORD"}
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
		log.Fatalf("[Fusion Engine] %v", err)
	}
	engine := NewFusionEngine()
	fmt.Println("[Fusion Engine] Temporal decay anomaly engine & SSE listening on :8081...")
	log.Fatal(http.ListenAndServe(":8081", engine.routes()))
}
