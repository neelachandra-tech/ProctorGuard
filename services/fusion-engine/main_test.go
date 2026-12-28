package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFusionEngine_IngestAndDecay(t *testing.T) {
	engine := NewFusionEngine()

	// Ingest an anomaly event
	event := AnomalyEvent{
		SessionID:   "SESS-TEST",
		ExamineeID:  "EX-TEST",
		EventType:   "GAZE_STRAY",
		Weight:      0.8,
		TimestampMs: time.Now().UnixMilli(),
	}

	state := engine.IngestEvent(event)
	if state == nil {
		t.Fatal("Expected non-nil state")
	}

	if state.ThreatStatus == "" {
		t.Errorf("Expected threat status to be set")
	}

	if state.RiskScore <= 0 {
		t.Errorf("Expected non-zero risk score, got %f", state.RiskScore)
	}
}

func TestFusionEngine_EvidenceBundle(t *testing.T) {
	engine := NewFusionEngine()
	event := AnomalyEvent{
		SessionID:   "SESS-9042",
		ExamineeID:  "EX-9042",
		EventType:   "FACE_MISMATCH",
		Weight:      0.9,
		TimestampMs: time.Now().UnixMilli(),
	}
	engine.IngestEvent(event)

	bundle, err := engine.GenerateEvidenceBundle("SESS-9042")
	if err != nil {
		t.Fatalf("Failed to generate evidence bundle: %v", err)
	}

	if bundle.IntegrityHashSHA256 == "" {
		t.Errorf("Expected SHA-256 hash to be generated")
	}
	if bundle.TotalEvents == 0 {
		t.Errorf("Expected non-zero total events")
	}
}

func TestFusionEngine_Intervene(t *testing.T) {
	engine := NewFusionEngine()
	engine.RegisterSession(SessionRegisterRequest{
		SessionID:    "SESS-9042",
		ExamineeID:   "EX-9042",
		ExamineeName: "Alex Rivera",
		Course:       "CS-401 Distributed Systems",
	})
	routes := engine.routes()

	interveneReq := map[string]string{
		"session_id":  "SESS-9042",
		"action":      "WARN",
		"reason":      "Repeated gaze deviation detected",
		"examiner_id": "PR-809",
	}
	body, _ := json.Marshal(interveneReq)

	req, _ := http.NewRequest("POST", "/api/v1/fusion/intervene", bytes.NewBuffer(body))
	rr := httptest.NewRecorder()
	routes.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Errorf("Expected 200 OK, got %d (%s)", rr.Code, rr.Body.String())
	}

	if len(engine.activeStates["SESS-9042"].Interventions) != 1 {
		t.Errorf("Expected 1 intervention recorded")
	}

	badReq, _ := http.NewRequest("POST", "/api/v1/fusion/intervene", bytes.NewBufferString(`{"session_id":"SESS-9042","action":"INVALID"}`))
	badRR := httptest.NewRecorder()
	routes.ServeHTTP(badRR, badReq)
	if badRR.Code != http.StatusBadRequest {
		t.Errorf("Expected 400 BadRequest for invalid action, got %d", badRR.Code)
	}
}

func TestFusionEngine_RegisterSessionRoute(t *testing.T) {
	engine := NewFusionEngine()
	routes := engine.routes()

	payload := `{"session_id":"SESS-7777","examinee_id":"EX-7777","examinee_name":"Priya Nair","course":"CS-502 Systems"}`
	req, _ := http.NewRequest("POST", "/api/v1/fusion/session/register", bytes.NewBufferString(payload))
	rr := httptest.NewRecorder()
	routes.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("Expected 200 OK, got %d", rr.Code)
	}

	bundle, err := engine.GenerateEvidenceBundle("SESS-7777")
	if err != nil {
		t.Fatalf("Expected registered session bundle, got error: %v", err)
	}
	if bundle.ExamineeName != "Priya Nair" {
		t.Errorf("Expected ExamineeName Priya Nair, got %s", bundle.ExamineeName)
	}
}

func TestFusionEngine_ConcurrentIngestAndEvidence(t *testing.T) {
	engine := NewFusionEngine()
	engine.RegisterSession(SessionRegisterRequest{
		SessionID:    "SESS-9042",
		ExamineeID:   "EX-9042",
		ExamineeName: "Alex Rivera",
		Course:       "CS-401 Distributed Systems",
	})
	done := make(chan bool, 2)

	go func() {
		for i := 0; i < 50; i++ {
			engine.IngestEvent(AnomalyEvent{
				SessionID:   "SESS-9042",
				ExamineeID:  "EX-9042",
				EventType:   "GAZE_STRAY",
				Weight:      0.4,
				TimestampMs: time.Now().UnixMilli(),
			})
		}
		done <- true
	}()

	go func() {
		for i := 0; i < 50; i++ {
			if _, err := engine.GenerateEvidenceBundle("SESS-9042"); err != nil {
				t.Errorf("Unexpected error generating bundle: %v", err)
			}
		}
		done <- true
	}()

	<-done
	<-done
}

func TestFusionEngine_MinioSignedPut(t *testing.T) {
	var gotAuth, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	code := minioSignedPut(srv.URL, "minio_admin", "minio_secure_pass", "/proctorguard-evidence/bundles/test.json", []byte(`{"ok":true}`), "application/json")
	if code != http.StatusOK {
		t.Fatalf("Expected 200 OK, got %d", code)
	}
	if !strings.HasPrefix(gotAuth, "AWS4-HMAC-SHA256 Credential=minio_admin/") {
		t.Errorf("Unexpected SigV4 Authorization header: %s", gotAuth)
	}
	if gotPath != "/proctorguard-evidence/bundles/test.json" {
		t.Errorf("Unexpected path: %s", gotPath)
	}
}

func TestTimescaleEscapeAndPBKDF2(t *testing.T) {
	escaped := pgEscapeLiteral("O'Reilly\x00")
	if escaped != "'O''Reilly'" {
		t.Fatalf("Unexpected escaped literal: %s", escaped)
	}
	dk := pbkdf2SHA256([]byte("pencil"), []byte("salt"), 4096)
	if len(dk) != 32 {
		t.Fatalf("Expected 32-byte derived key, got %d", len(dk))
	}
}

func TestFusionEngine_AutoBundleOnCriticalAndContentHash(t *testing.T) {
	putCh := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".json") {
			putCh <- r.URL.Path
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	engine := NewFusionEngine()
	engine.minioEndpoint = srv.URL
	engine.redisAddr = ""
	engine.timescaleCfg.Addr = ""

	now := time.Now().UnixMilli()
	engine.IngestEvent(AnomalyEvent{SessionID: "SESS-CRIT", ExamineeID: "EX-1", EventType: "FACE_MISMATCH", Weight: 0.85, TimestampMs: now})
	engine.IngestEvent(AnomalyEvent{SessionID: "SESS-CRIT", ExamineeID: "EX-1", EventType: "MULTIPLE_FACES", Weight: 0.95, TimestampMs: now})
	st := engine.IngestEvent(AnomalyEvent{SessionID: "SESS-CRIT", ExamineeID: "EX-1", EventType: "SECOND_SPEAKER", Weight: 0.90, TimestampMs: now})
	if st.ThreatStatus != "CRITICAL" || st.RiskScore < 0.70 {
		t.Fatalf("Expected CRITICAL risk >= 0.70, got %s (%.4f)", st.ThreatStatus, st.RiskScore)
	}

	select {
	case path := <-putCh:
		if !strings.Contains(path, "/bundles/EVD-SESS-CRIT-") {
			t.Fatalf("Unexpected bundle upload path: %s", path)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("Expected automatic MinIO EvidenceBundle PUT on CRITICAL risk")
	}

	req, _ := http.NewRequest("GET", "/api/v1/fusion/bundles?session_id=SESS-CRIT", nil)
	rr := httptest.NewRecorder()
	engine.routes().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"total":1`) {
		t.Fatalf("Expected 1 archived bundle for SESS-CRIT, got %d (%s)", rr.Code, rr.Body.String())
	}

	// Verify hash changes when event content changes at identical metadata/timestamp
	snapA := &AnomalyState{
		SessionID:    "SESS-H",
		ExamineeID:   "EX-H",
		ExamineeName: "Test",
		Events:       []AnomalyEvent{{SessionID: "SESS-H", ExamineeID: "EX-H", EventType: "GAZE_STRAY", Weight: 0.45, Description: "left", TimestampMs: now}},
		RiskScore:    0.15,
		ThreatStatus: "CLEAR",
	}
	snapB := &AnomalyState{
		SessionID:    "SESS-H",
		ExamineeID:   "EX-H",
		ExamineeName: "Test",
		Events:       []AnomalyEvent{{SessionID: "SESS-H", ExamineeID: "EX-H", EventType: "AUDIO_WHISPER", Weight: 0.45, Description: "right", TimestampMs: now}},
		RiskScore:    0.15,
		ThreatStatus: "CLEAR",
	}
	bA := buildEvidenceBundle(snapA, now)
	bB := buildEvidenceBundle(snapB, now)
	if bA.IntegrityHashSHA256 == bB.IntegrityHashSHA256 {
		t.Fatalf("Expected SHA-256 hash to depend on bundle event contents")
	}
}

func TestValidateProductionSecrets(t *testing.T) {
	t.Setenv("PROCTORGUARD_ENV", "development")
	if err := validateProductionSecrets(); err != nil {
		t.Fatalf("Expected nil in development mode, got %v", err)
	}
	t.Setenv("PROCTORGUARD_ENV", "production")
	t.Setenv("MINIO_ACCESS_KEY", "")
	t.Setenv("MINIO_SECRET_KEY", "")
	t.Setenv("TIMESCALE_PASSWORD", "")
	if err := validateProductionSecrets(); err == nil {
		t.Fatalf("Expected error when required production secrets are missing")
	}
	t.Setenv("MINIO_ACCESS_KEY", "prod-access")
	t.Setenv("MINIO_SECRET_KEY", "prod-secret")
	t.Setenv("TIMESCALE_PASSWORD", "prod-pg-pass")
	if err := validateProductionSecrets(); err != nil {
		t.Fatalf("Expected nil when production secrets are set, got %v", err)
	}
}
