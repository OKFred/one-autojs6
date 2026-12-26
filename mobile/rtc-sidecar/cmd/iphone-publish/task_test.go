package main

import (
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

/**
 * @param t Go test runner.
 * @returns Nothing. Prove unconfigured LAN and untrusted TURN endpoints are refused before dialing.
 */
func TestScopedRoute(t *testing.T) {
	ctx := context.Background()
	for _, bad := range []string{"", "0.0.0.0/0", "10.0.0.0/8", "192.168.42.1/24", "127.0.0.0/24", "203.0.113.0/24", "::1/128"} {
		if _, err := routeFor(ctx, taskPolicy{LAN: bad}, []byte(direct)); err == nil {
			t.Fatal("unsafe subnet")
		}
	}
	route, err := routeFor(ctx, taskPolicy{LAN: "192.168.42.0/24"}, []byte(direct))
	if err != nil || !route.local(net.ParseIP("192.168.42.3")) || route.remote(net.ParseIP("10.1.2.3")) {
		t.Fatal("wrong interface scope")
	}
	const valid = `{"type":"ready","relay":true,"iceServers":[{"urls":["turns:192.0.2.2:443?transport=tcp"],"username":"sample01","credential":"fixture-not-a-real-key"}]}`
	if _, err = routeFor(ctx, taskPolicy{Host: "192.0.2.2"}, []byte(valid)); err != nil {
		t.Fatal("TLS relay refused")
	}
	for _, bad := range []string{strings.Replace(valid, "turns:", "turn:", 1), strings.Replace(valid, "tcp", "udp", 1), strings.Replace(valid, "192.0.2.2", "127.0.0.1", 1)} {
		if _, err = routeFor(ctx, taskPolicy{Host: "192.0.2.2"}, []byte(bad)); err == nil {
			t.Fatal("unsafe relay")
		}
	}
	raw := strings.Replace(valid, "192.0.2.2", "10.0.0.1", 1)
	if _, err = routeFor(ctx, taskPolicy{Host: "10.0.0.1"}, []byte(raw)); err == nil {
		t.Fatal("private relay")
	}
}

/**
 * @param t Go test runner.
 * @returns Nothing. A stop must end authorization without an offer or video input.
 */
func TestPublisherHostStop(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	routes := make(chan taskRoute, 1)
	offers := make(chan string, 1)
	go readHost(ctx, reader, cancel, routes, offers)
	wire := `{"host":"host.test","lan":"192.168.42.0/24"}` + "\n" + direct + "\n" + `{"type":"lease"}` + "\n" + `{"type":"stop"}` + "\n"
	if _, err := io.WriteString(writer, wire); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
		if !errors.Is(context.Cause(ctx), errStop) || len(routes) != 1 || len(offers) != 0 {
			t.Fatal("unexpected signaling state")
		}
	case <-time.After(time.Second):
		t.Fatal("stop timed out")
	}
}
