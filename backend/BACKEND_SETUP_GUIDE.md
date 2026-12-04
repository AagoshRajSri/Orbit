# Backend Setup & Improvements Guide

## Quick Start

### 1. Install Dependencies

```bash
cd backend
npm install
```

### 2. Environment Configuration

```bash
# Copy the example file
cp .env.example .env

# Edit .env with your values:
# - MONGODB_URI: Your MongoDB connection string
# - JWT_SECRET: Random 32+ character string
# - FRONTEND_URL: Your frontend URL (usually http://localhost:5173 for dev)
```

### 3. Start Development Server

```bash
npm run dev
```

The server will start on `http://localhost:5001` by default.

---

## Recent Improvements & Fixes

### Error Handling Enhancements

✅ **Socket.IO Connection Fallback**: Socket emission failures no longer crash the request - messages are still saved to the database

### Database Improvements

✅ **Connection Pool Optimization**:

- Max pool size: 10 connections
- Min pool size: 5 connections
- Automatic retry on transient failures
- Idle connection cleanup

✅ **Connection Event Handling**: Added monitoring for disconnections and errors

### Environment Validation

✅ **Comprehensive Startup Validation**:

- Checks all required environment variables before starting
- Detailed error messages for missing configuration
- Better startup logging with ✓/✗ indicators

### Code Safety Improvements

✅ **Nonce-based Join Code Generation**: Added max attempts limit to prevent infinite loops in Nexus creation

✅ **Password Strength Validation**: Reset password endpoint now validates:

- Minimum 6 characters
- Maximum 128 characters

---

## API Endpoints Summary

### Authentication Routes

- `POST /api/auth/signup` - Traditional signup
- `POST /api/auth/login` - Traditional login
- `POST /api/auth/logout` - Logout (clears cookies)
- `PUT /api/auth/update-profile` - Update user profile
- `DELETE /api/auth/delete-account` - Delete user account
- `GET /api/auth/check` - Check authentication status

### Messages

- `GET /api/message/:id` - Get messages with a user
- `POST /api/message/:id` - Send message

### Nexus (Group Chats)

- `POST /api/nexus` - Create a nexus
- `GET /api/nexus` - Get user's nexuses
- `PUT /api/nexus/:nexusId` - Update nexus info
- `POST /api/nexus/join` - Join a nexus with code
- `POST /api/nexus/:nexusId/message` - Send message to nexus

---

## Security Features

### General Security

- **Session Tracking**: All sessions stored in database, can be remotely invalidated
- **CORS Protection**: Configurable allowed origins
- **Helmet.js**: Security HTTP headers
- **HPP Protection**: HTTP Parameter Pollution protection
- **Rate Limiting**: Global and per-endpoint rate limits

### Data Protection

- **Audit Logging**: Security events logged with IP, user agent, and risk score
- **TTL Indexes**: Old logs automatically cleaned up after 30 days

---

## Troubleshooting

### Server Won't Start

1. Check that MongoDB is running and accessible
2. Verify all required environment variables are set
3. Check that port 5001 is not in use
4. Run `npm install` to ensure dependencies are installed

### Socket.IO Issues

1. Verify FRONTEND_URL is correctly set with protocol (http/https)
2. Check that Socket.IO port is accessible from frontend
3. Ensure cookies are being sent with requests (check CORS credentials settings)

---

## Performance Optimization Tips

1. **Database Indexing**: All critical fields are indexed for fast queries
2. **Connection Pooling**: Already optimized with proper pool sizes
3. **Rate Limiting**: Prevents abuse and resource exhaustion
4. **TTL Cleanup**: Old audit logs are automatically removed

---

## Production Deployment Checklist

Before deploying to production:

- [ ] Set `NODE_ENV=production` in environment variables
- [ ] Generate strong random values for JWT_SECRET (32+ chars)
- [ ] Set DEV_AUTH_BYPASS=false
- [ ] Configure MongoDB replica set for session persistence
- [ ] Set proper FRONTEND_URL values
- [ ] Set up HTTPS/SSL certificates
- [ ] Enable security headers in production
- [ ] Set up logging and monitoring
- [ ] Configure backups for MongoDB
- [ ] Test all authentication flows
- [ ] Load test rate limiters

---

## Development Mode Features

### DEV_AUTH_BYPASS

When `DEV_AUTH_BYPASS=true` and `NODE_ENV=development`:

- Authentication checks are skipped
- A dev user is automatically injected: `DevUser` with email `dev@orbit.app`
- Useful for testing UI without authentication

---

## Questions or Issues?

See `KNOWN_ISSUES.md` at the repository root.
