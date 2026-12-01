// Login API, ported from the legacy ndsc_hari/Login.aspx(.cs) page.
//
// Legacy flow                                   -> API
//   Page_Load (greeting, thought of the day)    -> GET  /v1/auth/login-info
//   txtUserId_TextChanged (name / blocked)      -> POST /v1/auth/check-user
//   btnLogin_Click -> CheckCredentials          -> POST /v1/auth/login
//   DynamicButton_Click (company buttons)       -> POST /v1/auth/select-company
//     GetCompanyPrefix, GetGlContDetails, GetParamDet, UserLogs
//
// All SQL uses bind variables; the legacy page concatenated user input.
const { query } = require('../config/db');
const { encrypt } = require('../utils/legacyCrypto');
const { signToken } = require('../middleware/auth');

// Legacy page allowed 5 attempts (ViewState["Count"] = 5) before blocking.
const MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS) || 5;
// Per-user failed attempts. In memory, so it resets when the app restarts and
// is not shared between instances (same scope as the legacy per-page ViewState).
const failedAttempts = new Map();

// PSSWRDMAIN has one Yes/No column per company: c10, c20 ... c150.
const COMPANY_COLUMNS = Array.from({ length: 15 }, (_, i) => `C${(i + 1) * 10}`);

const str = (v) => (v === null || v === undefined ? '' : String(v));
const isoDate = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null);
const int = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function badRequest(res, message) {
  return res.status(400).json({ success: false, message });
}

function greeting(hour) {
  if (hour < 12) return 'Hi, Good Morning!';
  if (hour < 16) return 'Hi, Good Afternoon!';
  return 'Hi, Good Evening!';
}

function dayOfYear(d) {
  return Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 86400000);
}

// GET /v1/auth/login-info
exports.loginInfo = async (req, res, next) => {
  try {
    const now = new Date();
    const [tfd, glcont] = await Promise.all([
      query(`SELECT DES, AUTHOR FROM TFD WHERE DAY = :day`, { day: String(dayOfYear(now)) }),
      query(`SELECT COMPANYIMAGEPATH, COMPANYLOGOPATH FROM GLCONT`),
    ]);
    const t = tfd.rows[0];
    const g = glcont.rows[0];
    res.json({
      success: true,
      data: {
        greeting: greeting(now.getHours()),
        thought: t ? { text: str(t.DES), author: str(t.AUTHOR) } : null,
        backgroundImagePath: g ? str(g.COMPANYIMAGEPATH) : null,
        companyLogoPath: g ? str(g.COMPANYLOGOPATH) : null,
        defaultFinancialYear: now.getFullYear(),
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/auth/check-user  { userId }
exports.checkUser = async (req, res, next) => {
  try {
    const userId = str(req.body?.userId).trim();
    if (!userId) return badRequest(res, 'userId is required');

    const { rows } = await query(`SELECT UNAME, STATUS FROM PSSWRDMAIN WHERE UCODE = :userId`, { userId });
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Invalid UserID' });
    }
    const blocked = str(rows[0].STATUS) === 'B';
    res.json({
      success: true,
      data: {
        userId,
        userName: str(rows[0].UNAME).toUpperCase(),
        blocked,
        message: blocked ? 'Your Account Has Been Blocked, Please Contact System Administrator' : null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/auth/login  { userId, password, financialYear? }
exports.login = async (req, res, next) => {
  try {
    const userId = str(req.body?.userId).trim();
    const password = str(req.body?.password).trim();
    const financialYear = int(req.body?.financialYear) || new Date().getFullYear();
    if (!userId || !password) return badRequest(res, 'userId and password are required');

    const user = await query(`SELECT STATUS FROM PSSWRDMAIN WHERE UCODE = :userId`, { userId });
    if (!user.rows.length) {
      return res.status(401).json({ success: false, message: 'Invalid UserID' });
    }
    if (str(user.rows[0].STATUS) === 'B') {
      return res.status(403).json({
        success: false,
        message: 'Your Account Has Been Blocked, Please Contact System Administrator',
      });
    }

    const { rows } = await query(
      `SELECT UNAME, UTYPE, EMAIL, ${COMPANY_COLUMNS.join(', ')}
         FROM PSSWRDMAIN
        WHERE UCODE = :userId AND PSSWRD = :password`,
      { userId, password: encrypt(password) }
    );

    if (!rows.length) {
      const remaining = MAX_ATTEMPTS - ((failedAttempts.get(userId) || 0) + 1);
      if (remaining <= 0) {
        failedAttempts.delete(userId);
        await query(`UPDATE PSSWRDMAIN SET STATUS = 'B' WHERE UCODE = :userId`, { userId });
        return res.status(403).json({
          success: false,
          message: 'Your Account Has Been Blocked, Please Contact System Administrator',
        });
      }
      failedAttempts.set(userId, MAX_ATTEMPTS - remaining);
      return res.status(401).json({
        success: false,
        message: `Incorrect Password ${remaining} Attempts Remaining`,
        attemptsRemaining: remaining,
      });
    }
    failedAttempts.delete(userId);

    const u = rows[0];
    const comps = await query(`SELECT COMP_CD, COMPDESC, PREFIX FROM COMPMAST ORDER BY COMP_CD`);
    const companies = comps.rows
      .filter((c) => str(u[`C${str(c.COMP_CD).trim()}`]) === 'Yes')
      .map((c) => ({ companyCode: str(c.COMP_CD).trim(), companyName: str(c.COMPDESC), prefix: str(c.PREFIX) }));

    const profile = {
      userId,
      userName: str(u.UNAME),
      userType: str(u.UTYPE),
      email: str(u.EMAIL),
      financialYear,
    };

    res.json({
      success: true,
      message: 'Login Successfull, Please Select a Company.',
      data: {
        user: profile,
        companies,
        // Short-lived token, only valid for POST /v1/auth/select-company.
        loginToken: signToken({ stage: 'login', ...profile }, '10m'),
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/auth/select-company  { companyCode, deviceId? }   (Bearer loginToken)
exports.selectCompany = async (req, res, next) => {
  try {
    const companyCode = str(req.body?.companyCode).trim();
    if (!/^\d+$/.test(companyCode)) return badRequest(res, 'companyCode is required');

    const { userId, userName, userType, email, financialYear } = req.user;
    const column = `C${companyCode}`;
    if (!COMPANY_COLUMNS.includes(column)) {
      return res.status(403).json({ success: false, message: 'Access to this company is not allowed' });
    }

    // Re-check access and status, the token may be up to 10 minutes old.
    const access = await query(`SELECT STATUS, ${column} AS ALLOWED FROM PSSWRDMAIN WHERE UCODE = :userId`, { userId });
    const a = access.rows[0];
    if (!a || str(a.STATUS) === 'B' || str(a.ALLOWED) !== 'Yes') {
      return res.status(403).json({ success: false, message: 'Access to this company is not allowed' });
    }

    const binds = { companyCode };
    const [comp, gl, param] = await Promise.all([
      query(`SELECT COMPDESC FROM COMPMAST WHERE COMP_CD = :companyCode`, binds),
      query(
        `SELECT GLSHNAME, CLOSEDT, LAST_DT1, FUT_DT2, CURR_DT1, PL_AC, MENUNAME, GLOBALUSERID,
                COMPANYLOGOPATH, PASI_PERC, PASI_LIMIT, PASI_PERC_COMP1, PASI_PERC_COMP2,
                COMPANYEMAIL, GLOBALUSERID2, GLOBALUSERID3, SERVERIP, VAT,
                LETTER_HEADER, LETTER_FOOTER, GLADDR, PROBATION_DAYS_EMAIL
           FROM GLCONT WHERE COMP_CD = :companyCode`,
        binds
      ),
      query(
        `SELECT GCURR_CODE, GCURR_DESC, GCURR_DEC, FINYRMTH, RAY_DIS_KMS,
                EMP_AGE_LIMIT, EMP_AGE_LIMITMAX, DEP_AGE_LIMIT
           FROM PARAMDET WHERE COMP_CD = :companyCode`,
        binds
      ),
    ]);
    if (!comp.rows.length) {
      return res.status(404).json({ success: false, message: 'Company not found' });
    }

    const g = gl.rows[0] || {};
    const p = param.rows[0] || {};
    const company = {
      companyCode,
      companyName: str(comp.rows[0].COMPDESC),
      shortName: str(g.GLSHNAME),
      logoPath: str(g.COMPANYLOGOPATH),
      email: str(g.COMPANYEMAIL),
      address: str(g.GLADDR),
      letterHeader: str(g.LETTER_HEADER),
      letterFooter: str(g.LETTER_FOOTER),
      menuName: str(g.MENUNAME),
      serverIp: str(g.SERVERIP),
      vat: str(g.VAT),
      plAccount: str(g.PL_AC),
      closeDate: isoDate(g.CLOSEDT),
      lastDate1: isoDate(g.LAST_DT1),
      futureDate2: isoDate(g.FUT_DT2),
      currentDate1: isoDate(g.CURR_DT1),
      globalUserIds: [g.GLOBALUSERID, g.GLOBALUSERID2, g.GLOBALUSERID3].map(str),
      pasi: {
        percent: str(g.PASI_PERC),
        limit: str(g.PASI_LIMIT),
        percentComp1: str(g.PASI_PERC_COMP1),
        percentComp2: str(g.PASI_PERC_COMP2),
      },
      probationDaysEmail: str(g.PROBATION_DAYS_EMAIL),
    };
    const params = {
      currencyCode: str(p.GCURR_CODE),
      currencyDescription: str(p.GCURR_DESC),
      currencyDecimals: int(p.GCURR_DEC),
      finYearMonth: str(p.FINYRMTH),
      rayTotalKms: str(p.RAY_DIS_KMS),
      employeeAgeLimit: int(p.EMP_AGE_LIMIT),
      employeeAgeLimitMax: int(p.EMP_AGE_LIMITMAX),
      dependantAgeLimit: int(p.DEP_AGE_LIMIT),
    };

    // Legacy UserLogs(): one row per login. MACaddress held the server's MAC;
    // the API stores the client-supplied deviceId instead.
    await query(
      `INSERT INTO USERLOGS (PK, USERID, LOGINDATETIME, UTYPE, MACADDRESS, IPADDRESS, COMP_CD)
       VALUES (USERLOGS_SEQ.NEXTVAL, :userId, SYSDATE, :userType, :deviceId, :ip, :companyCode)`,
      {
        userId,
        userType,
        deviceId: str(req.body?.deviceId).slice(0, 50) || null,
        ip: req.ip || null,
        companyCode,
      }
    );

    const user = { userId, userName, userType, email, financialYear };
    res.json({
      success: true,
      data: {
        token: signToken(
          { stage: 'session', userId, userName, userType, companyCode, financialYear },
          process.env.JWT_EXPIRES_IN || '12h'
        ),
        user,
        company,
        params,
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/auth/me   (Bearer session token)
exports.me = (req, res) => {
  const { userId, userName, userType, companyCode, financialYear } = req.user;
  res.json({ success: true, data: { userId, userName, userType, companyCode, financialYear } });
};
