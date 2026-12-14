package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

type pgConfig struct {
	Addr     string
	User     string
	Password string
	Database string
}

type pgPool struct {
	mu    sync.Mutex
	conns map[string][]net.Conn
}

var gatewayPGPool = &pgPool{
	conns: make(map[string][]net.Conn),
}

func (p *pgPool) key(cfg pgConfig) string {
	return cfg.Addr + "|" + cfg.User + "|" + cfg.Database
}

func (p *pgPool) acquire(cfg pgConfig) (net.Conn, bool, error) {
	k := p.key(cfg)
	p.mu.Lock()
	list := p.conns[k]
	if n := len(list); n > 0 {
		conn := list[n-1]
		p.conns[k] = list[:n-1]
		p.mu.Unlock()
		return conn, true, nil
	}
	p.mu.Unlock()

	conn, err := net.DialTimeout("tcp", cfg.Addr, 450*time.Millisecond)
	if err != nil {
		return nil, false, err
	}
	_ = conn.SetDeadline(time.Now().Add(1500 * time.Millisecond))
	if err := pgStartupSCRAM(conn, cfg); err != nil {
		conn.Close()
		return nil, false, err
	}
	return conn, false, nil
}

func (p *pgPool) release(cfg pgConfig, conn net.Conn, healthy bool) {
	if !healthy {
		_ = pgSendMessage(conn, 'X', nil)
		conn.Close()
		return
	}
	k := p.key(cfg)
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.conns[k]) >= 6 {
		_ = pgSendMessage(conn, 'X', nil)
		conn.Close()
		return
	}
	_ = conn.SetDeadline(time.Time{})
	p.conns[k] = append(p.conns[k], conn)
}

func resolvePGConfig() pgConfig {
	return pgConfig{
		Addr:     envOrDefault("TIMESCALE_ADDR", "127.0.0.1:5432"),
		User:     envOrDefault("TIMESCALE_USER", "proctor_admin"),
		Password: envOrDefault("TIMESCALE_PASSWORD", "proctor_secure_pass"),
		Database: envOrDefault("TIMESCALE_DB", "proctorguard_audit"),
	}
}

func pgEscapeLiteral(val string) string {
	cleaned := strings.ReplaceAll(val, "\x00", "")
	return "'" + strings.ReplaceAll(cleaned, "'", "''") + "'"
}

func pbkdf2SHA256PG(password, salt []byte, iterations int) []byte {
	prf := func(key, data []byte) []byte {
		m := hmac.New(sha256.New, key)
		m.Write(data)
		return m.Sum(nil)
	}
	block := make([]byte, len(salt)+4)
	copy(block, salt)
	binary.BigEndian.PutUint32(block[len(salt):], 1)

	u := prf(password, block)
	out := make([]byte, len(u))
	copy(out, u)
	for i := 1; i < iterations; i++ {
		u = prf(password, u)
		for j := range out {
			out[j] ^= u[j]
		}
	}
	return out
}

func pgSendMessage(conn net.Conn, msgType byte, payload []byte) error {
	buf := make([]byte, 1+4+len(payload))
	buf[0] = msgType
	binary.BigEndian.PutUint32(buf[1:5], uint32(4+len(payload)))
	copy(buf[5:], payload)
	_, err := conn.Write(buf)
	return err
}

func pgReadPacket(conn net.Conn) (byte, []byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return 0, nil, err
	}
	length := int(binary.BigEndian.Uint32(hdr[1:5])) - 4
	if length < 0 || length > 1<<20 {
		return 0, nil, fmt.Errorf("invalid pg packet length: %d", length)
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(conn, payload); err != nil {
		return 0, nil, err
	}
	return hdr[0], payload, nil
}

func pgStartupSCRAM(conn net.Conn, cfg pgConfig) error {
	var body []byte
	body = append(body, "user\x00"...)
	body = append(body, cfg.User+"\x00"...)
	body = append(body, "database\x00"...)
	body = append(body, cfg.Database+"\x00\x00"...)

	startup := make([]byte, 8+len(body))
	binary.BigEndian.PutUint32(startup[0:4], uint32(8+len(body)))
	binary.BigEndian.PutUint32(startup[4:8], 196608)
	copy(startup[8:], body)
	if _, err := conn.Write(startup); err != nil {
		return err
	}

	var nonceBytes [18]byte
	_, _ = rand.Read(nonceBytes[:])
	clientNonce := base64.StdEncoding.EncodeToString(nonceBytes[:])
	clientFirstBare := "n=" + cfg.User + ",r=" + clientNonce
	clientFirst := "n,," + clientFirstBare

	for {
		msgType, payload, err := pgReadPacket(conn)
		if err != nil {
			return err
		}
		switch msgType {
		case 'R':
			if len(payload) < 4 {
				return fmt.Errorf("malformed pg auth packet")
			}
			authType := binary.BigEndian.Uint32(payload[0:4])
			switch authType {
			case 0:
			case 10:
				var sasl []byte
				sasl = append(sasl, "SCRAM-SHA-256\x00"...)
				var lenBuf [4]byte
				binary.BigEndian.PutUint32(lenBuf[:], uint32(len(clientFirst)))
				sasl = append(sasl, lenBuf[:]...)
				sasl = append(sasl, clientFirst...)
				if err := pgSendMessage(conn, 'p', sasl); err != nil {
					return err
				}
			case 11:
				serverFirst := string(payload[4:])
				fields := map[string]string{}
				for _, part := range strings.Split(serverFirst, ",") {
					if eq := strings.IndexByte(part, '='); eq > 0 {
						fields[part[:eq]] = part[eq+1:]
					}
				}
				salt, err := base64.StdEncoding.DecodeString(fields["s"])
				if err != nil {
					return err
				}
				iter, err := strconv.Atoi(fields["i"])
				if err != nil {
					return err
				}
				salted := pbkdf2SHA256PG([]byte(cfg.Password), salt, iter)
				clientKey := hmacSHA256Bytes(salted, "Client Key")
				storedHash := sha256.Sum256(clientKey)
				clientFinalNoProof := "c=biws,r=" + fields["r"]
				authMsg := clientFirstBare + "," + serverFirst + "," + clientFinalNoProof
				clientSig := hmacSHA256Bytes(storedHash[:], authMsg)
				proof := make([]byte, len(clientKey))
				for i := range proof {
					proof[i] = clientKey[i] ^ clientSig[i]
				}
				clientFinal := clientFinalNoProof + ",p=" + base64.StdEncoding.EncodeToString(proof)
				if err := pgSendMessage(conn, 'p', []byte(clientFinal)); err != nil {
					return err
				}
			case 12:
			default:
				return fmt.Errorf("unsupported pg auth type: %d", authType)
			}
		case 'Z':
			return nil
		case 'E':
			return fmt.Errorf("pg auth error: %s", string(payload))
		}
	}
}

func hmacSHA256Bytes(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(data))
	return mac.Sum(nil)
}

func pgExec(cfg pgConfig, sqlQuery string) error {
	if cfg.Addr == "" {
		return fmt.Errorf("pg disabled")
	}
	for attempt := 0; attempt < 2; attempt++ {
		conn, reused, err := gatewayPGPool.acquire(cfg)
		if err != nil {
			return err
		}
		_ = conn.SetDeadline(time.Now().Add(1500 * time.Millisecond))
		if err := pgSendMessage(conn, 'Q', append([]byte(sqlQuery), 0)); err != nil {
			gatewayPGPool.release(cfg, conn, false)
			if reused && attempt == 0 {
				continue
			}
			return err
		}
		healthy := true
		var qErr error
		for {
			msgType, payload, err := pgReadPacket(conn)
			if err != nil {
				healthy = false
				qErr = err
				break
			}
			if msgType == 'E' {
				qErr = fmt.Errorf("pg query error: %s", string(payload))
			}
			if msgType == 'Z' {
				break
			}
		}
		gatewayPGPool.release(cfg, conn, healthy)
		if !healthy && reused && attempt == 0 {
			continue
		}
		return qErr
	}
	return fmt.Errorf("pg exec failed after retry")
}

func pgQuery(cfg pgConfig, sqlQuery string) ([][]string, error) {
	if cfg.Addr == "" {
		return nil, fmt.Errorf("pg disabled")
	}
	for attempt := 0; attempt < 2; attempt++ {
		conn, reused, err := gatewayPGPool.acquire(cfg)
		if err != nil {
			return nil, err
		}
		_ = conn.SetDeadline(time.Now().Add(2000 * time.Millisecond))
		if err := pgSendMessage(conn, 'Q', append([]byte(sqlQuery), 0)); err != nil {
			gatewayPGPool.release(cfg, conn, false)
			if reused && attempt == 0 {
				continue
			}
			return nil, err
		}

		var rows [][]string
		var qErr error
		healthy := true
		for {
			msgType, payload, err := pgReadPacket(conn)
			if err != nil {
				healthy = false
				qErr = err
				break
			}
			if msgType == 'D' {
				if len(payload) < 2 {
					continue
				}
				colCount := int(binary.BigEndian.Uint16(payload[0:2]))
				offset := 2
				row := make([]string, colCount)
				for i := 0; i < colCount && offset+4 <= len(payload); i++ {
					colLen := int(int32(binary.BigEndian.Uint32(payload[offset : offset+4])))
					offset += 4
					if colLen < 0 {
						row[i] = ""
						continue
					}
					if offset+colLen > len(payload) {
						break
					}
					row[i] = string(payload[offset : offset+colLen])
					offset += colLen
				}
				rows = append(rows, row)
			} else if msgType == 'E' {
				qErr = fmt.Errorf("pg query error: %s", string(payload))
			} else if msgType == 'Z' {
				break
			}
		}
		gatewayPGPool.release(cfg, conn, healthy)
		if !healthy && reused && attempt == 0 {
			continue
		}
		return rows, qErr
	}
	return nil, fmt.Errorf("pg query failed after retry")
}

func ensureSchema(cfg pgConfig) error {
	ddl := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT UNIQUE NOT NULL,
			role TEXT NOT NULL,
			password_hash TEXT NOT NULL,
			enrolled_face_embedding DOUBLE PRECISION[],
			enrolled_pitch_hz DOUBLE PRECISION DEFAULT 140.0,
			enrolled_dwell_ms DOUBLE PRECISION DEFAULT 110.0,
			enrolled_flight_ms DOUBLE PRECISION DEFAULT 135.0,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);`,
		`CREATE TABLE IF NOT EXISTS exams (
			id TEXT PRIMARY KEY,
			course TEXT NOT NULL,
			title TEXT NOT NULL,
			duration_sec INTEGER NOT NULL DEFAULT 3600,
			created_by TEXT NOT NULL,
			questions_json TEXT NOT NULL,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);`,
		`CREATE TABLE IF NOT EXISTS exam_sessions (
			session_id TEXT PRIMARY KEY,
			exam_id TEXT NOT NULL,
			examinee_id TEXT NOT NULL,
			examinee_name TEXT NOT NULL,
			course TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'ACTIVE',
			risk_score DOUBLE PRECISION NOT NULL DEFAULT 0.0,
			threat_status TEXT NOT NULL DEFAULT 'CLEAR',
			answers_json TEXT,
			started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			submitted_at TIMESTAMPTZ,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);`,
		`CREATE TABLE IF NOT EXISTS appeals (
			reference_id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			examinee_id TEXT NOT NULL,
			examinee_name TEXT,
			appeal_text TEXT NOT NULL,
			audit_hash_sha256 TEXT,
			status TEXT NOT NULL DEFAULT 'SUBMITTED',
			submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);`,
	}
	for _, stmt := range ddl {
		if err := pgExec(cfg, stmt); err != nil {
			return err
		}
	}
	return nil
}
