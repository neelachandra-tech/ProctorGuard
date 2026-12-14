package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

type ExamQuestionDef struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Type    string   `json:"type"` // "MULTIPLE_CHOICE", "SHORT_ANSWER", "ESSAY"
	Prompt  string   `json:"prompt"`
	Options []string `json:"options,omitempty"`
}

type ExamDefinition struct {
	ID          string            `json:"id"`
	Course      string            `json:"course"`
	Title       string            `json:"title"`
	DurationSec int               `json:"duration_sec"`
	CreatedBy   string            `json:"created_by"`
	Questions   []ExamQuestionDef `json:"questions"`
	CreatedAtMs int64             `json:"created_at_ms"`
}

type ExamSubmission struct {
	SubmissionID  string            `json:"submission_id"`
	SessionID     string            `json:"session_id"`
	ExamID        string            `json:"exam_id"`
	ExamineeID    string            `json:"examinee_id"`
	ExamineeName  string            `json:"examinee_name"`
	Answers       map[string]string `json:"answers"`
	SubmittedAtMs int64             `json:"submitted_at_ms"`
}

func randomHexID(prefix string, numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return prefix + strings.ToUpper(hex.EncodeToString(b))
}

func seedDefaultData() {
	registry.mu.Lock()
	defer registry.mu.Unlock()

	if len(registry.users) == 0 {
		exPass := hashPassword("exam2026", "pg_ex_9042")
		prPass := hashPassword("proctor2026", "pg_pr_809")

		registry.users["alex.rivera@university.edu"] = &UserAccount{
			ID:               "EX-9042",
			Name:             "Alex Rivera",
			Email:            "alex.rivera@university.edu",
			Role:             "EXAMINEE",
			PasswordHash:     exPass,
			EnrolledPitchHz:  140.0,
			EnrolledDwellMs:  110.0,
			EnrolledFlightMs: 135.0,
		}
		registry.users["proctor@university.edu"] = &UserAccount{
			ID:           "PR-809",
			Name:         "Dr. Evelyn Vance",
			Email:        "proctor@university.edu",
			Role:         "PROCTOR",
			PasswordHash: prPass,
		}
	}

	if len(registry.exams) == 0 {
		registry.exams["EXAM-2026-FINAL"] = &ExamDefinition{
			ID:          "EXAM-2026-FINAL",
			Course:      "CS-401 Distributed Systems",
			Title:       "CS-401 Distributed Systems Final Examination",
			DurationSec: 3600,
			CreatedBy:   "PR-809",
			CreatedAtMs: time.Now().UnixMilli(),
			Questions: []ExamQuestionDef{
				{
					ID:     "Q1",
					Title:  "Raft Consensus Leader Election",
					Type:   "MULTIPLE_CHOICE",
					Prompt: "In the Raft consensus algorithm, how does a follower node transition cleanly into the candidate state without causing perpetual split votes across a cluster?",
					Options: []string{
						"A. Deterministic fixed 50ms broadcast intervals across every node",
						"B. Randomized election timeouts combined with incremented term numbers and VoteRequest RPCs",
						"C. Unilateral self-promotion whenever the local write-ahead log is empty",
						"D. Round-robin token passing without quorum majority checks",
					},
				},
				{
					ID:     "Q2",
					Title:  "CAP Theorem Under Partition",
					Type:   "ESSAY",
					Prompt: "Explain how a replicated storage system chooses between linearizability (CP) and availability (AP) during a network partition, and describe concrete quorum math (R + W > N) that guarantees linearizable reads.",
				},
				{
					ID:     "Q3",
					Title:  "Two-Phase Commit vs Saga Pattern",
					Type:   "SHORT_ANSWER",
					Prompt: "Compare blocking failure modes in Two-Phase Commit (2PC) against compensating transactions in an orchestrated Saga across microservices.",
				},
			},
		}
	}
}

func hydrateRegistryFromPostgres() {
	cfg := resolvePGConfig()
	if cfg.Addr == "" {
		return
	}
	if err := ensureSchema(cfg); err != nil {
		return
	}

	if uRows, err := pgQuery(cfg, "SELECT id, name, email, role, password_hash, enrolled_pitch_hz, enrolled_dwell_ms, enrolled_flight_ms FROM users;"); err == nil && len(uRows) > 0 {
		registry.mu.Lock()
		for _, r := range uRows {
			if len(r) < 8 || r[2] == "" {
				continue
			}
			pitch, _ := strconv.ParseFloat(r[5], 64)
			dwell, _ := strconv.ParseFloat(r[6], 64)
			flight, _ := strconv.ParseFloat(r[7], 64)
			registry.users[strings.ToLower(r[2])] = &UserAccount{
				ID:               r[0],
				Name:             r[1],
				Email:            strings.ToLower(r[2]),
				Role:             r[3],
				PasswordHash:     r[4],
				EnrolledPitchHz:  pitch,
				EnrolledDwellMs:  dwell,
				EnrolledFlightMs: flight,
			}
		}
		registry.mu.Unlock()
	}

	if eRows, err := pgQuery(cfg, "SELECT id, course, title, duration_sec, created_by, questions_json, CAST(EXTRACT(EPOCH FROM created_at)*1000 AS BIGINT) FROM exams;"); err == nil && len(eRows) > 0 {
		registry.mu.Lock()
		for _, r := range eRows {
			if len(r) < 7 || r[0] == "" {
				continue
			}
			dur, _ := strconv.Atoi(r[3])
			createdMs, _ := strconv.ParseInt(r[6], 10, 64)
			var qs []ExamQuestionDef
			_ = json.Unmarshal([]byte(r[5]), &qs)
			registry.exams[r[0]] = &ExamDefinition{
				ID:          r[0],
				Course:      r[1],
				Title:       r[2],
				DurationSec: dur,
				CreatedBy:   r[4],
				Questions:   qs,
				CreatedAtMs: createdMs,
			}
		}
		registry.mu.Unlock()
	}

	if sRows, err := pgQuery(cfg, "SELECT session_id, examinee_id, examinee_name, course, exam_id, status, CAST(EXTRACT(EPOCH FROM started_at)*1000 AS BIGINT), COALESCE(answers_json,'') FROM exam_sessions;"); err == nil && len(sRows) > 0 {
		registry.mu.Lock()
		for _, r := range sRows {
			if len(r) < 8 || r[0] == "" {
				continue
			}
			startedMs, _ := strconv.ParseInt(r[6], 10, 64)
			registry.sessions[r[0]] = &ActiveSession{
				SessionID:    r[0],
				ExamineeID:   r[1],
				ExamineeName: r[2],
				Course:       r[3],
				ExamID:       r[4],
				Status:       r[5],
				StartTimeMs:  startedMs,
			}
			if r[7] != "" {
				var ans map[string]string
				if json.Unmarshal([]byte(r[7]), &ans) == nil {
					if r[5] == "SUBMITTED" {
						registry.submissions[r[0]] = &ExamSubmission{
							SubmissionID:  "SUB-" + r[0],
							SessionID:     r[0],
							ExamID:        r[4],
							ExamineeID:    r[1],
							ExamineeName:  r[2],
							Answers:       ans,
							SubmittedAtMs: startedMs,
						}
					} else {
						registry.drafts[r[0]] = ans
					}
				}
			}
		}
		registry.mu.Unlock()
	}

	if aRows, err := pgQuery(cfg, "SELECT reference_id, session_id, examinee_id, COALESCE(examinee_name,''), appeal_text, COALESCE(audit_hash_sha256,''), COALESCE(status,'SUBMITTED'), CAST(EXTRACT(EPOCH FROM submitted_at)*1000 AS BIGINT) FROM appeals ORDER BY submitted_at DESC;"); err == nil && len(aRows) > 0 {
		registry.mu.Lock()
		for _, r := range aRows {
			if len(r) < 8 || r[0] == "" {
				continue
			}
			subMs, _ := strconv.ParseInt(r[7], 10, 64)
			registry.appeals = append(registry.appeals, GrievanceAppeal{
				ReferenceID:   r[0],
				SessionID:     r[1],
				ExamineeID:    r[2],
				ExamineeName:  r[3],
				AppealText:    r[4],
				AuditHashSHA:  r[5],
				Status:        r[6],
				SubmittedAtMs: subMs,
			})
		}
		registry.mu.Unlock()
	}

	persistSeedToPostgresAsync()
}

func persistSeedToPostgresAsync() {
	cfg := resolvePGConfig()
	if cfg.Addr == "" {
		return
	}
	registry.mu.RLock()
	usersCopy := make([]*UserAccount, 0, len(registry.users))
	for _, u := range registry.users {
		usersCopy = append(usersCopy, u)
	}
	examsCopy := make([]*ExamDefinition, 0, len(registry.exams))
	for _, ex := range registry.exams {
		examsCopy = append(examsCopy, ex)
	}
	registry.mu.RUnlock()

	go func() {
		for _, u := range usersCopy {
			q := fmt.Sprintf(
				"INSERT INTO users (id, name, email, role, password_hash, enrolled_pitch_hz, enrolled_dwell_ms, enrolled_flight_ms) VALUES (%s, %s, %s, %s, %s, %f, %f, %f) ON CONFLICT (id) DO NOTHING;",
				pgEscapeLiteral(u.ID), pgEscapeLiteral(u.Name), pgEscapeLiteral(u.Email),
				pgEscapeLiteral(u.Role), pgEscapeLiteral(u.PasswordHash),
				u.EnrolledPitchHz, u.EnrolledDwellMs, u.EnrolledFlightMs,
			)
			_ = pgExec(cfg, q)
		}
		for _, ex := range examsCopy {
			qBytes, _ := json.Marshal(ex.Questions)
			q := fmt.Sprintf(
				"INSERT INTO exams (id, course, title, duration_sec, created_by, questions_json) VALUES (%s, %s, %s, %d, %s, %s) ON CONFLICT (id) DO NOTHING;",
				pgEscapeLiteral(ex.ID), pgEscapeLiteral(ex.Course), pgEscapeLiteral(ex.Title),
				ex.DurationSec, pgEscapeLiteral(ex.CreatedBy), pgEscapeLiteral(string(qBytes)),
			)
			_ = pgExec(cfg, q)
		}
	}()
}
