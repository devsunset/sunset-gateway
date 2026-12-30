package main

import (
	"net/http"
	"strconv"
)

func (a *App) registerAuthRoutes(rt *router) {
	rt.add(http.MethodPost, "/api/auth/login", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		body, err := a.readAdminBody(r)
		if err != nil {
			return err
		}
		var input struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if err := decodeBody(body, &input); err != nil {
			return err
		}
		if err := checkString("username", input.Username, 1, 100); err != nil {
			return err
		}
		if err := checkString("password", input.Password, 1, 200); err != nil {
			return err
		}
		ctx := r.Context()

		// 로그인 실패 잠금: 계정+IP 기준 5분 안에 5회 실패하면 잠급니다(kv 공유).
		limitKey := "login-fail:" + input.Username + ":" + rc.ClientIP
		failures := 0
		if raw, ok, err := a.Kv.Get(ctx, limitKey); err == nil && ok {
			failures, _ = strconv.Atoi(raw)
		}
		if failures >= 5 {
			w.Header().Set("Retry-After", "300")
			writeJSON(w, 429, map[string]any{
				"error": map[string]any{
					"code":    "LOGIN_LOCKED",
					"message": "로그인 실패가 반복되어 계정이 잠겼습니다. 5분 후 다시 시도하십시오.",
				},
			})
			return nil
		}

		users, err := listTyped[UserDoc](ctx, a.Store, "users")
		if err != nil {
			return err
		}
		var user *UserDoc
		for i := range users {
			if users[i].Username == input.Username {
				user = &users[i]
				break
			}
		}
		ok := user != nil && user.Enabled && verifyPassword(input.Password, user.PasswordHash)
		if !ok {
			_, _ = a.Kv.Increment(ctx, limitKey, 300)
			var userID *string
			if user != nil {
				userID = &user.ID
			}
			a.audit(ctx, rc, "auth.login.failed", "user", userID, "로그인 실패: "+input.Username)
			return errUnauthorized("사용자 이름 또는 비밀번호가 올바르지 않습니다.", "LOGIN_FAILED")
		}

		_ = a.Kv.Delete(ctx, limitKey)
		now := nowIso()
		user.LastLoginAt = &now
		user.UpdatedAt = now
		if err := putTyped(ctx, a.Store, "users", user.ID, *user); err != nil {
			return err
		}
		roles, err := listTyped[RoleDoc](ctx, a.Store, "roles")
		if err != nil {
			return err
		}
		authUser := resolveAuthUser(roles, user)
		token, err := signToken(a.Config, user)
		if err != nil {
			return err
		}
		http.SetCookie(w, &http.Cookie{
			Name: "sunset_token", Value: token, HttpOnly: true,
			SameSite: http.SameSiteLaxMode, Path: "/", MaxAge: 8 * 60 * 60,
		})
		rc.AuthUser = authUser
		a.audit(ctx, rc, "auth.login", "user", &user.ID, "로그인: "+user.Username)
		writeJSON(w, 200, map[string]any{
			"token": token,
			"user": map[string]any{
				"id": authUser.ID, "username": authUser.Username,
				"displayName": authUser.DisplayName, "roles": authUser.Roles,
			},
			"permissions":        authUser.Permissions,
			"mustChangePassword": authUser.MustChangePassword,
		})
		return nil
	})

	rt.add(http.MethodGet, "/api/auth/me",
		a.requirePermission("", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			user, err := getTyped[UserDoc](r.Context(), a.Store, "users", rc.AuthUser.ID)
			if err != nil {
				return err
			}
			if user == nil {
				return errUnauthorized("", "")
			}
			roles, err := listTyped[RoleDoc](r.Context(), a.Store, "roles")
			if err != nil {
				return err
			}
			writeJSON(w, 200, map[string]any{
				"user":               publicUser(user, roles),
				"permissions":        rc.AuthUser.Permissions,
				"mustChangePassword": user.MustChangePassword,
			})
			return nil
		}))

	rt.add(http.MethodPost, "/api/auth/change-password",
		a.requirePermission("", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input struct {
				CurrentPassword string `json:"currentPassword"`
				NewPassword     string `json:"newPassword"`
			}
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := checkString("currentPassword", input.CurrentPassword, 1, 200); err != nil {
				return err
			}
			if err := checkString("newPassword", input.NewPassword, 8, 200); err != nil {
				return err
			}
			ctx := r.Context()
			user, err := getTyped[UserDoc](ctx, a.Store, "users", rc.AuthUser.ID)
			if err != nil {
				return err
			}
			if user == nil {
				return errUnauthorized("", "")
			}
			if !verifyPassword(input.CurrentPassword, user.PasswordHash) {
				return badRequestError("현재 비밀번호가 올바르지 않습니다.", "CURRENT_PASSWORD_INVALID")
			}
			if input.CurrentPassword == input.NewPassword {
				return badRequestError("새 비밀번호는 현재 비밀번호와 달라야 합니다.", "")
			}
			hash, err := hashPassword(input.NewPassword)
			if err != nil {
				return err
			}
			user.PasswordHash = hash
			user.MustChangePassword = false
			user.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "users", user.ID, *user); err != nil {
				return err
			}
			a.audit(ctx, rc, "auth.change-password", "user", &user.ID, "비밀번호 변경")
			writeJSON(w, 200, map[string]any{"ok": true, "mustChangePassword": false})
			return nil
		}))

	rt.add(http.MethodPost, "/api/auth/logout", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		http.SetCookie(w, &http.Cookie{
			Name: "sunset_token", Value: "", Path: "/", MaxAge: -1,
			HttpOnly: true, SameSite: http.SameSiteLaxMode,
		})
		writeJSON(w, 200, map[string]any{"ok": true})
		return nil
	})
}
