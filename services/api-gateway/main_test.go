package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func getTestToken(t *testing.T, identifier, password string) string {
	t.Helper()
	mux := gatewayRoutes()
	body, _ := json.Marshal(map[string]string{
		"identifier": identifier,
		"password":   password,
	})
	req, _ := http.NewRequest("POST", "/api/v1/auth/login", bytes.NewBuffer(body))
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("Login failed for %s: %d %s", identifier, rr.Code, rr.Body.String())
	}
	var resp struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil || resp.Token == "" {
		t.Fatalf("Expected valid JWT token, got err=%v body=%s", err, rr.Body.String())
	}
	return resp.Token
}

func TestRBAC_UnauthenticatedAndWrongRoleBlocked(t *testing.T) {
	mux := gatewayRoutes()

	// 1. Unauthenticated /api/v1/exams -> 401 Unauthorized
	req, _ := http.NewRequest("GET", "/api/v1/exams", nil)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("Expected 401 Unauthorized without token, got %d", rr.Code)
	}

	// 2. Examinee token calling proctor-only /api/v1/sessions -> 403 Forbidden
	exTok := getTestToken(t, "alex.rivera@university.edu", "exam2026")
	req2, _ := http.NewRequest("GET", "/api/v1/sessions", nil)
	req2.Header.Set("Authorization", "Bearer "+exTok)
	rr2 := httptest.NewRecorder()
	mux.ServeHTTP(rr2, req2)
	if rr2.Code != http.StatusForbidden {
		t.Fatalf("Expected 403 Forbidden for EXAMINEE on /api/v1/sessions, got %d", rr2.Code)
	}

	// 3. Examinee token calling proctor-only /api/v1/fusion/bundles -> 403 Forbidden
	req3, _ := http.NewRequest("GET", "/api/v1/fusion/bundles", nil)
	req3.Header.Set("Authorization", "Bearer "+exTok)
	rr3 := httptest.NewRecorder()
	mux.ServeHTTP(rr3, req3)
	if rr3.Code != http.StatusForbidden {
		t.Fatalf("Expected 403 Forbidden for EXAMINEE on /api/v1/fusion/bundles, got %d", rr3.Code)
	}
}

func TestVerifySessionHandler_SuccessAndVMForbidden(t *testing.T) {
	mux := gatewayRoutes()
	exTok := getTestToken(t, "alex.rivera@university.edu", "exam2026")

	reqBody := SessionVerificationRequest{
		SessionID:   "SESS-TEST-101",
		ExamineeID:  "EX-9042",
		DeviceToken: "DEV-TOK-77",
		IsVM:        false,
	}
	jsonBytes, _ := json.Marshal(reqBody)
	req, _ := http.NewRequest("POST", "/api/v1/session/verify", bytes.NewBuffer(jsonBytes))
	req.Header.Set("Authorization", "Bearer "+exTok)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("Expected 200 OK, got %d (%s)", rr.Code, rr.Body.String())
	}

	var resp SessionVerificationResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("Failed to decode response JSON: %v", err)
	}
	if resp.Status != "VERIFIED_SESSION_ACTIVE" || resp.SessionJWT == "" {
		t.Errorf("Unexpected verify response: %+v", resp)
	}

	// VM must return 403
	vmBytes, _ := json.Marshal(SessionVerificationRequest{
		SessionID:   "SESS-TEST-VM",
		DeviceToken: "DEV-TOK-88",
		IsVM:        true,
	})
	vmReq, _ := http.NewRequest("POST", "/api/v1/session/verify", bytes.NewBuffer(vmBytes))
	vmReq.Header.Set("Authorization", "Bearer "+exTok)
	vmRR := httptest.NewRecorder()
	mux.ServeHTTP(vmRR, vmReq)
	if vmRR.Code != http.StatusForbidden {
		t.Errorf("Expected 403 Forbidden for VM, got %d", vmRR.Code)
	}
}

func TestExamsCreateListAndSubmitFlow(t *testing.T) {
	mux := gatewayRoutes()
	prTok := getTestToken(t, "proctor@university.edu", "proctor2026")
	exTok := getTestToken(t, "EX-9042", "exam2026")

	// Proctor creates a new exam
	newExam := `{
		"id": "EXAM-NEW-99",
		"course": "CS-450 Operating Systems",
		"title": "Midterm Quiz",
		"duration_sec": 1800,
		"questions": [{"id":"Q1","title":"Locks","type":"SHORT_ANSWER","prompt":"Define spinlock."}]
	}`
	createReq, _ := http.NewRequest("POST", "/api/v1/exams", bytes.NewBufferString(newExam))
	createReq.Header.Set("Authorization", "Bearer "+prTok)
	createRR := httptest.NewRecorder()
	mux.ServeHTTP(createRR, createReq)
	if createRR.Code != http.StatusCreated {
		t.Fatalf("Expected 201 Created creating exam, got %d (%s)", createRR.Code, createRR.Body.String())
	}

	// Candidate fetches exam & submits answer
	submitPayload := `{"session_id":"SESS-9042","exam_id":"EXAM-NEW-99","answers":{"Q1":"Busy-waiting mutex lock"}}`
	subReq, _ := http.NewRequest("POST", "/api/v1/exam/submit", bytes.NewBufferString(submitPayload))
	subReq.Header.Set("Authorization", "Bearer "+exTok)
	subRR := httptest.NewRecorder()
	mux.ServeHTTP(subRR, subReq)
	if subRR.Code != http.StatusOK {
		t.Fatalf("Expected 200 OK submitting exam, got %d (%s)", subRR.Code, subRR.Body.String())
	}

	// Proctor retrieves submissions
	listReq, _ := http.NewRequest("GET", "/api/v1/exam/submissions?exam_id=EXAM-NEW-99", nil)
	listReq.Header.Set("Authorization", "Bearer "+prTok)
	listRR := httptest.NewRecorder()
	mux.ServeHTTP(listRR, listReq)
	if listRR.Code != http.StatusOK {
		t.Fatalf("Expected 200 OK listing submissions, got %d", listRR.Code)
	}
}

func TestTelemetryAndAppealsAuthenticated(t *testing.T) {
	mux := gatewayRoutes()
	exTok := getTestToken(t, "alex.rivera@university.edu", "exam2026")
	prTok := getTestToken(t, "proctor@university.edu", "proctor2026")

	// Custom baseline keystroke test
	kBytes, _ := json.Marshal(KeystrokeTelemetryRequest{
		SessionID:       "SESS-9042",
		AverageDwellMs:  195.0,
		AverageFlightMs: 210.0,
		BaselineDwellMs: 190.0,
	})
	kReq, _ := http.NewRequest("POST", "/api/v1/telemetry/keystroke", bytes.NewBuffer(kBytes))
	kReq.Header.Set("Authorization", "Bearer "+exTok)
	kRR := httptest.NewRecorder()
	mux.ServeHTTP(kRR, kReq)
	if kRR.Code != http.StatusOK {
		t.Fatalf("Expected HTTP 200, got %d", kRR.Code)
	}

	// Appeal submit + retrieval
	aReq, _ := http.NewRequest("POST", "/api/v1/appeals", bytes.NewBufferString(`{"session_id":"SESS-9042","appeal_text":"Desk lamp flickered"}`))
	aReq.Header.Set("Authorization", "Bearer "+exTok)
	aRR := httptest.NewRecorder()
	mux.ServeHTTP(aRR, aReq)
	if aRR.Code != http.StatusCreated {
		t.Fatalf("Expected 201 Created appeal, got %d", aRR.Code)
	}

	getReq, _ := http.NewRequest("GET", "/api/v1/appeals?session_id=SESS-9042", nil)
	getReq.Header.Set("Authorization", "Bearer "+prTok)
	getRR := httptest.NewRecorder()
	mux.ServeHTTP(getRR, getReq)
	if getRR.Code != http.StatusOK {
		t.Fatalf("Expected 200 GET appeals, got %d", getRR.Code)
	}
}

func TestSignLiveKitJWT(t *testing.T) {
	tok := signLiveKitJWT("API_KEY_PROCTORGUARD", "SECRET_PROCTORGUARD_KEY_2026", "EX-9042", "SESS-9042")
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("Expected 3 JWT segments, got %d", len(parts))
	}
	for i, p := range parts {
		if p == "" {
			t.Errorf("JWT segment %d is empty", i)
		}
	}
}

func TestEnsureSchemaDisabledConfig(t *testing.T) {
	if err := ensureSchema(pgConfig{Addr: ""}); err == nil {
		t.Fatalf("Expected error when postgres address is empty")
	}
}

func TestDraftRestoreLiveKitRoomTokenAndAppealResolve(t *testing.T) {
	mux := gatewayRoutes()
	exTok := getTestToken(t, "alex.rivera@university.edu", "exam2026")
	prTok := getTestToken(t, "proctor@university.edu", "proctor2026")

	// 1. Draft save + restore
	saveReq, _ := http.NewRequest("POST", "/api/v1/exam/draft", bytes.NewBufferString(`{"session_id":"SESS-9042","exam_id":"EXAM-2026-FINAL","answers":{"Q1":"Option B"}}`))
	saveReq.Header.Set("Authorization", "Bearer "+exTok)
	saveRR := httptest.NewRecorder()
	mux.ServeHTTP(saveRR, saveReq)
	if saveRR.Code != http.StatusOK {
		t.Fatalf("Expected 200 saving draft, got %d", saveRR.Code)
	}

	getDraftReq, _ := http.NewRequest("GET", "/api/v1/exam/draft?session_id=SESS-9042", nil)
	getDraftReq.Header.Set("Authorization", "Bearer "+exTok)
	getDraftRR := httptest.NewRecorder()
	mux.ServeHTTP(getDraftRR, getDraftReq)
	if getDraftRR.Code != http.StatusOK || !strings.Contains(getDraftRR.Body.String(), "Option B") {
		t.Fatalf("Expected saved draft restored, got %d %s", getDraftRR.Code, getDraftRR.Body.String())
	}

	// 2. Proctor per-room LiveKit subscriber token
	lkReq, _ := http.NewRequest("GET", "/api/v1/livekit/token?room=SESS-9042", nil)
	lkReq.Header.Set("Authorization", "Bearer "+prTok)
	lkRR := httptest.NewRecorder()
	mux.ServeHTTP(lkRR, lkReq)
	if lkRR.Code != http.StatusOK || !strings.Contains(lkRR.Body.String(), "livekit_token") {
		t.Fatalf("Expected 200 livekit token, got %d %s", lkRR.Code, lkRR.Body.String())
	}

	// 3. Submit appeal then resolve as proctor
	apReq, _ := http.NewRequest("POST", "/api/v1/appeals", bytes.NewBufferString(`{"session_id":"SESS-9042","reference_id":"GRV-TEST-01","appeal_text":"Camera unfocused briefly"}`))
	apReq.Header.Set("Authorization", "Bearer "+exTok)
	apRR := httptest.NewRecorder()
	mux.ServeHTTP(apRR, apReq)
	if apRR.Code != http.StatusCreated {
		t.Fatalf("Expected 201 appeal, got %d", apRR.Code)
	}

	resReq, _ := http.NewRequest("POST", "/api/v1/appeals/resolve", bytes.NewBufferString(`{"reference_id":"GRV-TEST-01","status":"APPROVED"}`))
	resReq.Header.Set("Authorization", "Bearer "+prTok)
	resRR := httptest.NewRecorder()
	mux.ServeHTTP(resRR, resReq)
	if resRR.Code != http.StatusOK || !strings.Contains(resRR.Body.String(), `"APPROVED"`) {
		t.Fatalf("Expected 200 resolving appeal, got %d %s", resRR.Code, resRR.Body.String())
	}
}

func TestValidateProductionSecrets(t *testing.T) {
	t.Setenv("PROCTORGUARD_ENV", "development")
	if err := validateProductionSecrets(); err != nil {
		t.Fatalf("Expected nil in development mode, got %v", err)
	}
	t.Setenv("PROCTORGUARD_ENV", "production")
	t.Setenv("AUTH_JWT_SECRET", "")
	t.Setenv("LIVEKIT_API_KEY", "")
	t.Setenv("LIVEKIT_API_SECRET", "")
	if err := validateProductionSecrets(); err == nil {
		t.Fatalf("Expected error when required production secrets are missing")
	}
	t.Setenv("AUTH_JWT_SECRET", "test-jwt-secret")
	t.Setenv("LIVEKIT_API_KEY", "test-lk-key")
	t.Setenv("LIVEKIT_API_SECRET", "test-lk-secret")
	if err := validateProductionSecrets(); err != nil {
		t.Fatalf("Expected nil when production secrets are set, got %v", err)
	}
}
