import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SESClient, SendEmailCommand, SendRawEmailCommand } from "@aws-sdk/client-ses";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, ScanCommand, UpdateCommand, DeleteCommand, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { CognitoIdentityProviderClient, AdminListGroupsForUserCommand, GetUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";

const s3 = new S3Client({ region: "ca-central-1" });
const ses = new SESClient({ region: "ca-central-1" });
const sns = new SNSClient({ region: "ca-central-1" });
const ddbClient = new DynamoDBClient({ region: "ca-central-1" });
const ddbDocClient = DynamoDBDocumentClient.from(ddbClient);
const cognito = new CognitoIdentityProviderClient({ region: "ca-central-1" });
const bedrock = new BedrockRuntimeClient({ region: "ca-central-1" });

const BUCKET_NAME = "fiscalx-document-vault-673098723249";
const TABLE_NAME = "fiscalx-client-onboarding";
const USER_POOL_ID = "ca-central-1_omKzLVfdI";
const SENDER_EMAIL = "info@fiscalx.ca";
const OFFICE_EMAIL = "info@fiscalx.ca";
const MS_CLIENT_ID = "359dc7f8-359d-47ab-abcf-c0129559aacb";
const MS_TENANT_ID = "8793dd74-ad92-4663-a197-95c9e0955c5e";
const MS_CLIENT_SECRET = process.env.MS_CLIENT_SECRET;
const MS_REDIRECT_URI = "https://www.fiscalx.ca/admin/";

const QBO_CLIENT_ID = "ABpC4zd9xPXxZkN9AgXd8mGM2EvvT1Uiw1bt9BvUJHBRxvoXex";
const QBO_CLIENT_SECRET = process.env.QBO_CLIENT_SECRET;
const QBO_REDIRECT_URI = "https://fiscalx.ca/admin/";
const QBO_ENVIRONMENT = "production";

function escapeHtml(val) {
    return String(val ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function sanitizeCsvCell(val) {
    const str = String(val ?? "");
    const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
}

function maskSin(val) {
    const digits = String(val ?? "").replace(/\D/g, "");
    if (digits.length >= 3) return `***-***-${digits.slice(-3)}`;
    return digits ? "***" : "N/A";
}

async function getAuthenticatedUser(accessToken) {
    if (!accessToken) {
        const error = new Error("Unauthorized");
        error.statusCode = 401;
        throw error;
    }
    try {
        const user = await cognito.send(new GetUserCommand({ AccessToken: accessToken }));
        const emailAttr = user.UserAttributes.find(a => a.Name === "email");
        const userEmail = emailAttr ? emailAttr.Value : null;

        const command = new AdminListGroupsForUserCommand({
            UserPoolId: USER_POOL_ID,
            Username: user.Username
        });
        const result = await cognito.send(command);
        const groups = (result.Groups || []).map(g => g.GroupName);

        return { userEmail, groups, isValid: true };
    } catch (err) {
        console.error("Token authentication failed:", err.message);
        const error = new Error("Unauthorized");
        error.statusCode = 401;
        throw error;
    }
}

async function isStaff(accessToken) {
    try {
        const authData = await getAuthenticatedUser(accessToken);
        return authData.groups.includes("Staff");
    } catch (err) {
        return false;
    }
}

async function getMsAccessToken() {
    try {
        const configRes = await ddbDocClient.send(new ScanCommand({
            TableName: TABLE_NAME,
            FilterExpression: "userEmail = :e AND #ts = :t",
            ExpressionAttributeNames: { "#ts": "timestamp" },
            ExpressionAttributeValues: { ":e": "SYSTEM_CONFIG", ":t": "MICROSOFT_OUTLOOK_AUTH" }
        }));
        const configItem = (configRes.Items || [])[0];
        if (!configItem || !configItem.msRefreshToken) {
            console.warn("getMsAccessToken: No msRefreshToken found in SYSTEM_CONFIG/MICROSOFT_OUTLOOK_AUTH");
            return null;
        }

        const tokenRes = await fetch(`https://login.microsoftonline.com/common/oauth2/v2.0/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: MS_CLIENT_ID,
                client_secret: MS_CLIENT_SECRET,
                refresh_token: configItem.msRefreshToken,
                grant_type: 'refresh_token'
            })
        });
        const tokenData = await tokenRes.json();
        if (tokenData.error) {
            console.error("Microsoft Token Refresh Error Response:", tokenData.error, tokenData.error_description);
            return null;
        }

        // Persist rotated refresh token if Microsoft issued a new one
        if (tokenData.refresh_token && tokenData.refresh_token !== configItem.msRefreshToken) {
            try {
                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { "userEmail": "SYSTEM_CONFIG", "timestamp": "MICROSOFT_OUTLOOK_AUTH" },
                    UpdateExpression: "set msRefreshToken = :r, updatedAt = :u",
                    ExpressionAttributeValues: { ":r": tokenData.refresh_token, ":u": new Date().toISOString() }
                }));
            } catch (updateErr) {
                console.error("Failed to persist rotated MS refresh token:", updateErr.message);
            }
        }

        return tokenData.access_token || null;
    } catch (err) {
        console.error("Microsoft Token Refresh Exception:", err);
        return null;
    }
}

async function getQboAccessToken() {
    try {
        const configRes = await ddbDocClient.send(new ScanCommand({
            TableName: TABLE_NAME,
            FilterExpression: "userEmail = :e AND #ts = :t",
            ExpressionAttributeNames: { "#ts": "timestamp" },
            ExpressionAttributeValues: { ":e": "SYSTEM_CONFIG", ":t": "QUICKBOOKS_AUTH" }
        }));
        const configItem = (configRes.Items || [])[0];
        if (!configItem || !configItem.qboRefreshToken) return null;

        const authHeader = Buffer.from(`${QBO_CLIENT_ID}:${QBO_CLIENT_SECRET}`).toString('base64');

        const tokenRes = await fetch(`https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer`, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': `Basic ${authHeader}`
            },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: configItem.qboRefreshToken
            })
        });

        const tokenData = await tokenRes.json();
        if (!tokenData.access_token) throw new Error("QBO Token Refresh Failed");

        await ddbDocClient.send(new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { "userEmail": "SYSTEM_CONFIG", "timestamp": "QUICKBOOKS_AUTH" },
            UpdateExpression: "set qboRefreshToken = :r, updatedAt = :u",
            ExpressionAttributeValues: { ":r": tokenData.refresh_token, ":u": new Date().toISOString() }
        }));

        return { accessToken: tokenData.access_token, realmId: configItem.qboRealmId || "UNKNOWN" };
    } catch (err) {
        console.error("QuickBooks Token Refresh Error:", err);
        return null;
    }
}

async function getQboPhoneDirectory(baseUrl, qboAuth) {
    try {
        const custQuery = encodeURIComponent(`select Id, PrimaryPhone, Mobile from Customer MAXRESULTS 1000`);
        const custRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${custQuery}&minorversion=65`, {
            method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
        });
        const custData = await custRes.json();
        const customers = custData?.QueryResponse?.Customer || [];
        const phoneDirectory = {};
        for (const c of customers) {
            const phone = c.PrimaryPhone?.FreeFormNumber || c.Mobile?.FreeFormNumber;
            if (phone) phoneDirectory[c.Id] = phone;
        }
        return phoneDirectory;
    } catch (e) {
        console.error("Failed to fetch QBO customer directory:", e);
        return {};
    }
}

export const handler = async (event) => {
    // Define VIP Origins
    const requestOrigin = event.headers?.origin || event.headers?.Origin || "";
    const allowedOrigins = ["https://fiscalx.ca", "https://www.fiscalx.ca", "http://localhost:8080"];
    const originToAllow = allowedOrigins.includes(requestOrigin) ? requestOrigin : "https://fiscalx.ca";

    const headers = {
        "Access-Control-Allow-Origin": originToAllow,
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Amz-Date, X-Api-Key, X-Amz-Security-Token",
        "Access-Control-Allow-Methods": "OPTIONS,POST,GET"
    };

    if (event.requestContext && event.requestContext.httpMethod === "OPTIONS") {
        return { statusCode: 200, headers: headers, body: JSON.stringify({ message: "CORS preflight successful" }) };
    }

    try {
        const data = event.body ? JSON.parse(event.body) : event;
        console.log("Incoming Request Action:", data.action || "contact");
        const authHeader = (event.headers && (event.headers['authorization'] || event.headers['Authorization'])) || "";
        const accessToken = authHeader.replace("Bearer ", "").trim();

        if (data.action === "getUploadUrl") {
            try {
                const authData = await getAuthenticatedUser(accessToken);
                if (data.userEmail !== authData.userEmail) {
                    const staffCheck = await isStaff(accessToken);
                    if (!staffCheck) {
                        return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
                    }
                }
            } catch (err) {
                return { statusCode: 401, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
            }
            const rawFileName = String(data.fileName || "document").split(/[\\/]/).pop().replace(/\.{2,}/g, ".").replace(/^\.+/, "").trim() || "document";
            const fileName = rawFileName.slice(0, 180);
            const fileType = data.fileType;
            const userEmail = data.userEmail;

            const fileKey = `clients/${userEmail}/${Date.now()}-${fileName}`;
            const command = new PutObjectCommand({ Bucket: BUCKET_NAME, Key: fileKey, ContentType: fileType });
            const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 300 });

            return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", uploadUrl: uploadUrl, fileKey: fileKey }) };
        }

        if (data.action === "notifyUploadComplete") {
            let callerIsStaff = false;
            try {
                const authData = await getAuthenticatedUser(accessToken);
                callerIsStaff = authData.groups.includes("Staff");
                if (data.userEmail !== authData.userEmail && !callerIsStaff) {
                    return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
                }
            } catch (err) {
                return { statusCode: 401, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
            }

            const fileKey = String(data.fileKey || "");
            const userEmail = String(data.userEmail || "");
            if (!fileKey || (!callerIsStaff && !fileKey.startsWith(`clients/${userEmail}/`)) || fileKey.includes("..")) {
                return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Invalid file path." }) };
            }
            const fileName = fileKey.split("/").pop();
            const cleanFileName = fileName.substring(13);

            try {
                const scanParams = {
                    TableName: TABLE_NAME,
                    FilterExpression: "userEmail = :email",
                    ExpressionAttributeValues: { ":email": userEmail }
                };
                const scanResult = await ddbDocClient.send(new ScanCommand(scanParams));
                const userRecords = scanResult.Items || [];

                if (userRecords.length > 0) {
                    userRecords.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                    const latestRecord = userRecords[0];
                    const existingFiles = latestRecord.uploadedFiles || [];

                    if (!existingFiles.some(f => f.fileKey === fileKey)) {
                        existingFiles.push({ fileName: cleanFileName, fileKey: fileKey, uploadedAt: new Date().toISOString() });
                        await ddbDocClient.send(new UpdateCommand({
                            TableName: TABLE_NAME,
                            Key: { userEmail: latestRecord.userEmail, timestamp: latestRecord.timestamp },
                            UpdateExpression: "set uploadedFiles = :f, lastUpdated = :lu",
                            ExpressionAttributeValues: { ":f": existingFiles, ":lu": new Date().toISOString() }
                        }));
                    }
                } else {
                    await ddbDocClient.send(new PutCommand({
                        TableName: TABLE_NAME,
                        Item: {
                            userEmail: userEmail,
                            timestamp: new Date().toISOString(),
                            clientName: "Pending Client",
                            taxType: "Document Upload Only",
                            campaignStatus: "Pending",
                            lastUpdated: new Date().toISOString(),
                            uploadedFiles: [{ fileName: cleanFileName, fileKey: fileKey, uploadedAt: new Date().toISOString() }]
                        }
                    }));
                }
            } catch (dbError) {
                console.error("Failed to automatically link S3 upload to DynamoDB record:", dbError);
            }

            const downloadCommand = new GetObjectCommand({ Bucket: BUCKET_NAME, Key: fileKey });
            const downloadUrl = await getSignedUrl(s3, downloadCommand, { expiresIn: 604800 });

            const emailHtml = `
                <div style="font-family: sans-serif; padding: 20px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
                    <h2 style="color: #4f46e5; margin-bottom: 4px;">FiscalX Document Vault</h2>
                    <p style="font-size: 14px; color: #64748b; margin-top: 0;">Automated Client Upload Notification</p>
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;">
                    <p style="font-size: 15px;">Hello Administrative Team,</p>
                    <p style="font-size: 15px;">A client has successfully uploaded a new document to their secure private folder:</p>
                    <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px; background-color: #ffffff; border-radius: 8px; border: 1px solid #e2e8f0;">
                        <tr><td style="padding: 12px; font-weight: bold; color: #475569; width: 140px; border-bottom: 1px solid #e2e8f0;">Client Email:</td><td style="padding: 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(userEmail)}</td></tr>
                        <tr><td style="padding: 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">File Name:</td><td style="padding: 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(cleanFileName)}</td></tr>
                    </table>
                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${downloadUrl}" target="_blank" style="background-color: #4f46e5; color: #ffffff; text-decoration: none; padding: 14px 28px; font-weight: bold; font-size: 14px; border-radius: 8px;">Download Document Securely</a>
                    </div>
                </div>
            `;

            await ses.send(new SendEmailCommand({
                Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                Message: { Subject: { Charset: "UTF-8", Data: `[Vault Alert] New Client Upload from ${userEmail}` }, Body: { Html: { Charset: "UTF-8", Data: emailHtml } } }
            }));

            return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
        }

        // ==============================================================
        // ACTION: RECORD IMMUTABLE CLICKWRAP LEGAL CONSENT AUDIT TRAIL
        // ==============================================================
        if (data.action === "recordConsent") {
            const rawEmail = typeof data.userEmail === "string" ? data.userEmail.trim().toLowerCase() : "";
            if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) || rawEmail.length > 254 || data.termsAccepted !== true) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Invalid consent payload." }) };
            }
            const userEmail = rawEmail;
            const clientName = (typeof data.clientName === "string" && data.clientName.trim() ? data.clientName.trim().slice(0, 120) : "Registered Client");
            const clientIp = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp || "Unknown";
            const userAgent = String(event.headers?.['user-agent'] || event.headers?.['User-Agent'] || "Unknown").slice(0, 300);
            const acceptedAt = new Date().toISOString();
            const termsVersion = (typeof data.termsVersion === "string" && data.termsVersion.trim() ? data.termsVersion.trim().slice(0, 20) : "2026.1");

            try {
                await ddbDocClient.send(new PutCommand({
                    TableName: TABLE_NAME,
                    Item: {
                        userEmail: userEmail,
                        timestamp: acceptedAt,
                        clientName: clientName,
                        taxType: "Account Registration",
                        campaignStatus: "Registered",
                        lastUpdated: acceptedAt,
                        legalConsent: {
                            termsAccepted: true,
                            termsVersion: termsVersion,
                            acceptedAt: acceptedAt,
                            clientIp: clientIp,
                            userAgent: userAgent
                        }
                    }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                console.error("Failed to log legal consent audit record:", err);
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", warning: "Audit log fallback" }) };
            }
        }

        if (data.action === "submitTaxOrganizer") {
            try {
                const authData = await getAuthenticatedUser(accessToken);
                if (data.userEmail !== authData.userEmail) {
                    return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
                }
            } catch (err) {
                return { statusCode: 401, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
            }
            const {
                userEmail = "Unknown", taxType = "T1 Personal", craConsent = "Not Provided", howHeard = "Not Specified",
                personalInfo = {}, familyMembers = [], statusInCanada = {}, ontarioResidency = [], milestones = {},
                selfEmployed = {}, rentalIncome = {}, childCareBenefit = {}, corporateInfo = {}, notes = "None provided.", uploadedFiles = []
            } = data;

            const isT2 = taxType.includes("T2");
            const combinedName = isT2 ? corporateInfo.corpName : `${personalInfo.firstName || ""} ${personalInfo.middleName || ""} ${personalInfo.lastName || ""}`.trim();
            const timestamp = new Date().toISOString();

            // 1. BUILD THE EXCEL/CSV DATA
            const csvRows = [["Section", "Field", "Value"]];
            csvRows.push(["System", "Tax Type", taxType], ["System", "CRA Consent", craConsent], ["System", "Client Email", userEmail], ["System", "Client Notes", notes], ["System", "How Heard", howHeard]);

            if (isT2) {
                csvRows.push(
                    ["T2 Corporate", "Corporate Name", corporateInfo.corpName || "N/A"], ["T2 Corporate", "Business Number", corporateInfo.businessNumber || "N/A"],
                    ["T2 Corporate", "Date of Incorporation", corporateInfo.incDate || "N/A"], ["T2 Corporate", "Fiscal Year End", corporateInfo.fiscalYearEnd || "N/A"],
                    ["T2 Corporate", "Bookkeeping Software", corporateInfo.software || "N/A"], ["T2 Corporate", "Primary Industry", corporateInfo.industry || "N/A"],
                    ["T2 Remittance", "GST/HST Registered", corporateInfo.remittance?.gst || "no"], ["T2 Remittance", "Payroll Registered", corporateInfo.remittance?.payroll || "no"]
                );
                if (corporateInfo.directors && corporateInfo.directors.length > 0) {
                    corporateInfo.directors.forEach((d, index) => { csvRows.push(["Director " + (index + 1), "Name", d.name], ["Director " + (index + 1), "SIN", d.sin], ["Director " + (index + 1), "Share %", d.share], ["Director " + (index + 1), "Role", d.role]); });
                }
            } else {
                csvRows.push(
                    ["T1 Personal", "Full Name", combinedName || "N/A"], ["T1 Personal", "SIN", personalInfo.sin || "N/A"], ["T1 Personal", "Telephone", personalInfo.telephone || "N/A"], ["T1 Personal", "Address", personalInfo.address || "N/A"], ["T1 Personal", "US Citizen", personalInfo.usCitizen || "N/A"], ["T1 Personal", "Marital Status", personalInfo.maritalStatus || "N/A"], ["T1 Personal", "Spousal Income ($)", personalInfo.spousalIncome || "0.00"],
                    ["T1 Status", "Immigration Status", statusInCanada.status || "N/A"], ["T1 Status", "Entry Date", statusInCanada.entryDate || "N/A"]
                );
            }

            // 2. SAVE CSV DIRECTLY TO S3
            const csvString = csvRows.map(row => row.map(cell => sanitizeCsvCell(cell)).join(',')).join('\n');
            const csvKey = `clients/${userEmail}/${Date.now()}-${taxType.substring(0, 2)}-Organizer.csv`;
            await s3.send(new PutObjectCommand({ Bucket: BUCKET_NAME, Key: csvKey, Body: csvString, ContentType: "text/csv" }));

            // 3. INJECT THE CSV INTO THE KANBAN VAULT
            const mappedUploadedFiles = uploadedFiles.map(f => ({ ...f, uploadedAt: f.uploadedAt || new Date().toISOString() }));
            const allFiles = [...mappedUploadedFiles];
            allFiles.push({ fileName: `[Data] ${taxType} Organizer.csv`, fileKey: csvKey, uploadedAt: new Date().toISOString() });

            // 4. SAVE EVERYTHING TO DYNAMODB
            const organizerClientIp = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp || "Unknown";
            const organizerUserAgent = event.headers?.['user-agent'] || event.headers?.['User-Agent'] || "Unknown";

            await ddbDocClient.send(new PutCommand({
                TableName: TABLE_NAME,
                Item: {
                    userEmail: userEmail, timestamp: timestamp, taxType: taxType, craConsent: craConsent, clientName: combinedName,
                    amountOwed: "0.00", amountCollected: "0.00", campaignStatus: "Pending", lastUpdated: new Date().toISOString(), howHeard: howHeard, notes: notes,
                    uploadedFiles: allFiles, personalInfo: personalInfo, corporateInfo: corporateInfo, statusInCanada: statusInCanada,
                    familyMembers: familyMembers, ontarioResidency: ontarioResidency, milestones: milestones, selfEmployed: selfEmployed,
                    rentalIncome: rentalIncome, childCareBenefit: childCareBenefit,
                    paymentConfirmed: false, finalFiles: [],
                    craConsentTimestamp: new Date().toISOString(),
                    legalConsent: {
                        termsAccepted: true,
                        termsVersion: "2026.1",
                        acceptedAt: timestamp,
                        clientIp: organizerClientIp,
                        userAgent: organizerUserAgent
                    }
                }
            }));

            // 5. BUILD THE "GOD VIEW" EMAIL
            let godViewHtml = `<table style="width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 13px;">`;
            // Skip the header row (index 0) and loop through all data
            for (let i = 1; i < csvRows.length; i++) {
                const fieldLabel = csvRows[i][1];
                const displayValue = fieldLabel === "SIN" ? maskSin(csvRows[i][2]) : csvRows[i][2];
                godViewHtml += `<tr>
                    <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #475569; width: 40%;">${escapeHtml(fieldLabel)}:</td>
                    <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #0f172a;">${escapeHtml(displayValue)}</td>
                </tr>`;
            }
            godViewHtml += `</table>`;

            // Build a permanent, non-expiring link that points to the CRM dashboard
            const permanentDownloadLink = `https://www.fiscalx.ca/admin/`;

            const organizerHtml = `
                <div style="font-family: sans-serif; padding: 20px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 650px; margin: 0 auto; border: 1px solid #e2e8f0;">
                    <h2 style="color: #059669; margin-bottom: 4px;">FiscalX Professional Portal</h2>
                    <p style="font-size: 14px; color: #64748b; margin-top: 0;">Completed Tax Organizer (${taxType})</p>
                    
                    <div style="margin-top: 20px; padding: 15px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px;">
                        <h3 style="margin-top: 0; color: #0f172a; font-size: 15px; border-bottom: 2px solid #059669; padding-bottom: 5px;">God View: Client Submission Data</h3>
                        ${godViewHtml}
                    </div>

                    <div style="margin-top: 25px; padding: 15px; background-color: #fef3c7; border: 1px solid #fde68a; border-radius: 8px;">
                        <p style="font-size: 13px; color: #92400e; margin: 0;"><strong>${allFiles.length - 1} PDF/Image Documents</strong> were securely uploaded by the client.</p>
                        <p style="font-size: 13px; color: #92400e; margin-top: 5px;">The complete Excel CSV file has also been generated.</p>
                    </div>

                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${permanentDownloadLink}" target="_blank" style="background-color: #059669; color: #ffffff; text-decoration: none; padding: 14px 28px; font-weight: bold; font-size: 14px; border-radius: 8px;">📂 Open CRM to Download Files & Excel</a>
                    </div>
                </div>
            `;

            await ses.send(new SendEmailCommand({
                Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                Message: { Subject: { Charset: "UTF-8", Data: `[${taxType}] Complete Onboarding from ${combinedName || userEmail}` }, Body: { Html: { Charset: "UTF-8", Data: organizerHtml } } }
            }));

            return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: "Your onboarding organizer and files have been securely compiled and delivered." }) };
        }

        if (data.action === "getCrmData") {
            const adminEmail = data.adminEmail;

            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            let clients = [];
            try {
                // Optimized GSI Queries: Fetch only CRM leads by status, completely bypassing QBO Invoices and Configs (O(1) lookups)
                const statuses = ['Pending', 'In Progress', 'Completed'];
                for (const status of statuses) {
                    const queryResult = await ddbDocClient.send(new QueryCommand({
                        TableName: TABLE_NAME,
                        IndexName: "campaignStatus-index",
                        KeyConditionExpression: "campaignStatus = :status",
                        ExpressionAttributeValues: { ":status": status }
                    }));
                    if (queryResult.Items) clients = clients.concat(queryResult.Items);
                }
            } catch (error) {
                // Graceful fallback to ScanCommand if the AWS GSI is still in "CREATING" status
                console.warn("GSI not ready, falling back to Scan:", error.message);
                const scanResult = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME }));
                clients = (scanResult.Items || []).filter(c => c.userEmail !== "SYSTEM_CONFIG" && !c.userEmail.includes("QBO_INVOICE#"));
            }

            const total = clients.length;
            const inProgress = clients.filter(c => c.campaignStatus === 'Pending' || c.campaignStatus === 'In Progress').length;
            const completed = clients.filter(c => c.campaignStatus === 'Completed').length;

            return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", stats: { total, inProgress, completed }, clients: clients }) };
        }

        if (data.action === "updateClientStatus") {
            const adminEmail = data.adminEmail;
            const clientEmail = data.clientEmail;
            const clientTimestamp = data.timestamp;
            const newStatus = data.newStatus;

            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            try {
                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { "userEmail": String(clientEmail), "timestamp": String(clientTimestamp) },
                    UpdateExpression: "set campaignStatus = :s, lastUpdated = :lu",
                    ExpressionAttributeValues: { ":s": String(newStatus), ":lu": new Date().toISOString() }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: "Status updated successfully." }) };
            } catch (updateError) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: updateError.message }) };
            }
        }

        if (data.action === "updateClientAssignment") {
            const adminEmail = data.adminEmail;
            const clientEmail = data.clientEmail;
            const clientTimestamp = data.timestamp;
            const assignedTo = data.assignedTo;

            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            try {
                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { "userEmail": String(clientEmail), "timestamp": String(clientTimestamp) },
                    UpdateExpression: "set assignedTo = :a, lastUpdated = :lu",
                    ExpressionAttributeValues: { ":a": String(assignedTo), ":lu": new Date().toISOString() }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: "Assignment updated successfully." }) };
            } catch (updateError) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: updateError.message }) };
            }
        }

        if (data.action === "getDownloadUrl") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const downloadCommand = new GetObjectCommand({ Bucket: BUCKET_NAME, Key: data.fileKey });
                const secureUrl = await getSignedUrl(s3, downloadCommand, { expiresIn: 60 });
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", secureUrl: secureUrl }) };
            } catch (s3Error) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Decryption failed." }) };
            }
        }

        if (data.action === "getClientDownloadUrl") {
            let isAuthorizedStaff = false;
            try {
                const authData = await getAuthenticatedUser(accessToken);
                if (data.userEmail !== authData.userEmail) {
                    isAuthorizedStaff = await isStaff(accessToken);
                    if (!isAuthorizedStaff) {
                        return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
                    }
                }
            } catch (err) {
                return { statusCode: 401, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
            }
            if (!data.userEmail || !data.fileKey) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Missing file information." }) };
            }

            try {
                if (!isAuthorizedStaff) {
                    const scanResult = await ddbDocClient.send(new ScanCommand({
                        TableName: TABLE_NAME,
                        FilterExpression: "userEmail = :email",
                        ExpressionAttributeValues: { ":email": data.userEmail }
                    }));
                    const userRecords = scanResult.Items || [];
                    userRecords.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                    const latest = userRecords[0];
                    const allowedFiles = (latest && Array.isArray(latest.finalFiles)) ? latest.finalFiles : [];
                    const ownsFile = allowedFiles.some(f => f && f.fileKey === data.fileKey);
                    if (!latest || !latest.paymentConfirmed || !ownsFile) {
                        return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Access denied." }) };
                    }
                }

                const downloadCommand = new GetObjectCommand({ Bucket: BUCKET_NAME, Key: data.fileKey });
                const secureUrl = await getSignedUrl(s3, downloadCommand, { expiresIn: 60 });
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", secureUrl: secureUrl }) };
            } catch (s3Error) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Decryption failed." }) };
            }
        }

        if (data.action === "getClientStatus") {
            try {
                const authData = await getAuthenticatedUser(accessToken);
                if (data.userEmail !== authData.userEmail) {
                    const staffCheck = await isStaff(accessToken);
                    if (!staffCheck) {
                        return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
                    }
                }
            } catch (err) {
                return { statusCode: 401, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };
            }
            if (!data.userEmail) return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const scanResult = await ddbDocClient.send(new ScanCommand({
                    TableName: TABLE_NAME,
                    FilterExpression: "userEmail = :email",
                    ExpressionAttributeValues: { ":email": data.userEmail }
                }));
                const userRecords = scanResult.Items || [];

                if (userRecords.length > 0) {
                    userRecords.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                    return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", campaignStatus: userRecords[0].campaignStatus || "Pending", paymentConfirmed: userRecords[0].paymentConfirmed || false, finalFiles: userRecords[0].finalFiles || [] }) };
                } else {
                    return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", campaignStatus: "Unsubmitted", paymentConfirmed: false, finalFiles: [] }) };
                }
            } catch (dbError) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: dbError.message }) };
            }
        }

        if (data.action === "sendDocumentReminder") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const reminderHtml = `<div style="padding: 30px; font-family: sans-serif;"><h2 style="color: #4f46e5;">FiscalX Reminder</h2><p>Please upload: <strong>${escapeHtml(data.requestedDocName)}</strong></p></div>`;
                await ses.send(new SendEmailCommand({
                    Source: SENDER_EMAIL, Destination: { ToAddresses: [data.clientEmail] },
                    Message: { Subject: { Charset: "UTF-8", Data: `Document Reminder` }, Body: { Html: { Charset: "UTF-8", Data: reminderHtml } } }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "updateBillingStatus") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const scanResult = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME, FilterExpression: "userEmail = :email", ExpressionAttributeValues: { ":email": String(data.clientEmail) } }));
                const items = scanResult.Items || [];

                const finalFiles = Array.isArray(data.finalFiles) ? data.finalFiles : [];
                const paymentConfirmed = Boolean(data.paymentConfirmed);

                for (const item of items) {
                    await ddbDocClient.send(new UpdateCommand({
                        TableName: TABLE_NAME, Key: { "userEmail": item.userEmail, "timestamp": item.timestamp },
                        UpdateExpression: "set finalFiles = :f, paymentConfirmed = :p, lastUpdated = :lu", ExpressionAttributeValues: { ":f": finalFiles, ":p": paymentConfirmed, ":lu": new Date().toISOString() }
                    }));
                }

                if (paymentConfirmed && finalFiles.length > 0 && data.clientEmail) {
                    try {
                        const clientRecord = items[0] || {};
                        const clientName = escapeHtml(clientRecord.clientName || "Client");
                        const safeFileNames = finalFiles.map(f => escapeHtml(f.fileName || "Final-Return.pdf"));
                        const cleanToEmail = String(data.clientEmail).replace(/[\r\n]/g, "").trim();

                        const buildFinalReturnHtml = (introText, listItemsHtml) => `
                            <div style="font-family: sans-serif; padding: 24px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
                                <h2 style="color: #059669; margin-bottom: 4px;">Payment Confirmed &mdash; Final Tax Return Ready</h2>
                                <p style="font-size: 14px; color: #475569;">Hello ${clientName},</p>
                                <p style="font-size: 14px; color: #475569;">${introText}</p>
                                <ul style="font-size: 13px; color: #334155;">${listItemsHtml}</ul>
                                <div style="text-align: center; margin: 28px 0;">
                                    <a href="https://www.fiscalx.ca/dashboard/" target="_blank" style="background-color: #059669; color: #ffffff; text-decoration: none; padding: 12px 24px; font-weight: bold; font-size: 14px; border-radius: 8px;">Open Client Portal</a>
                                </div>
                                <p style="font-size: 12px; color: #64748b;">If you have any questions, please reply to this email or contact Wasim Kadri, CPA at info@fiscalx.ca.</p>
                            </div>`;

                        const attachments = [];
                        let totalBytes = 0;
                        const MAX_RAW_ATTACHMENT_BYTES = 7 * 1024 * 1024; // stay under SES 10MB limit after base64

                        for (const f of finalFiles) {
                            if (!f || !f.fileKey) continue;
                            const s3Obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: f.fileKey }));
                            const buf = Buffer.from(await s3Obj.Body.transformToByteArray());
                            totalBytes += buf.length;
                            if (totalBytes > MAX_RAW_ATTACHMENT_BYTES) break;
                            attachments.push({
                                fileName: String(f.fileName || "Final-Return.pdf").replace(/[\r\n"]/g, ""),
                                contentType: s3Obj.ContentType || "application/octet-stream",
                                data: buf
                            });
                        }

                        if (attachments.length === finalFiles.length && totalBytes <= MAX_RAW_ATTACHMENT_BYTES) {
                            const emailHtmlBody = buildFinalReturnHtml(
                                "Thank you for your payment. Your final tax return document(s) are attached to this email and have also been unlocked in your FiscalX Client Portal:",
                                safeFileNames.map(n => `<li>${n}</li>`).join("")
                            );
                            const boundary = `----=_FiscalX_${Date.now()}`;
                            const lines = [
                                `From: ${SENDER_EMAIL}`,
                                `To: ${cleanToEmail}`,
                                `Bcc: ${OFFICE_EMAIL}`,
                                `Subject: Payment Confirmed - Your Final Tax Return (FiscalX)`,
                                `MIME-Version: 1.0`,
                                `Content-Type: multipart/mixed; boundary="${boundary}"`,
                                ``,
                                `--${boundary}`,
                                `Content-Type: text/html; charset="UTF-8"`,
                                `Content-Transfer-Encoding: 7bit`,
                                ``,
                                emailHtmlBody,
                                ``
                            ];
                            for (const att of attachments) {
                                lines.push(
                                    `--${boundary}`,
                                    `Content-Type: ${att.contentType}; name="${att.fileName}"`,
                                    `Content-Disposition: attachment; filename="${att.fileName}"`,
                                    `Content-Transfer-Encoding: base64`,
                                    ``,
                                    att.data.toString("base64").replace(/(.{76})/g, "$1\r\n"),
                                    ``
                                );
                            }
                            lines.push(`--${boundary}--`, ``);

                            await ses.send(new SendRawEmailCommand({
                                RawMessage: { Data: Buffer.from(lines.join("\r\n")) }
                            }));
                        } else {
                            // Fallback if attachments exceed SES 10MB limit: send 7-day signed links + portal button
                            const linksHtml = [];
                            for (const f of finalFiles) {
                                if (!f || !f.fileKey) continue;
                                const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET_NAME, Key: f.fileKey }), { expiresIn: 604800 });
                                const label = escapeHtml(f.fileName || "Final Return");
                                linksHtml.push(`<li><a href="${url}" target="_blank" style="color: #059669; font-weight: bold;">Download ${label}</a> (expires in 7 days)</li>`);
                            }
                            const fallbackHtml = buildFinalReturnHtml(
                                "Thank you for your payment. Your final tax return document(s) are ready to download below and have also been unlocked in your FiscalX Client Portal:",
                                linksHtml.join("")
                            );
                            await ses.send(new SendEmailCommand({
                                Source: SENDER_EMAIL,
                                Destination: { ToAddresses: [cleanToEmail], BccAddresses: [OFFICE_EMAIL] },
                                Message: {
                                    Subject: { Charset: "UTF-8", Data: `Payment Confirmed - Your Final Tax Return (FiscalX)` },
                                    Body: { Html: { Charset: "UTF-8", Data: fallbackHtml } }
                                }
                            }));
                        }
                    } catch (emailErr) {
                        console.error("Failed to send final return email:", emailErr);
                    }
                }

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "exchangeMsCode") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const tokenResponse = await fetch(`https://login.microsoftonline.com/common/oauth2/v2.0/token`, {
                    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({ client_id: MS_CLIENT_ID, client_secret: MS_CLIENT_SECRET, code: data.code, redirect_uri: MS_REDIRECT_URI, grant_type: 'authorization_code' })
                });
                const tokenData = await tokenResponse.json();
                if (tokenData.error) throw new Error(tokenData.error);

                await ddbDocClient.send(new PutCommand({
                    TableName: TABLE_NAME, Item: { userEmail: "SYSTEM_CONFIG", timestamp: "MICROSOFT_OUTLOOK_AUTH", msRefreshToken: tokenData.refresh_token, updatedAt: new Date().toISOString() }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: "Outlook connected." }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "exchangeQboCode") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized Staff Access." }) };

            try {
                // Dynamically use the redirectUri sent by the frontend, fallback to hardcoded if empty
                const ALLOWED_REDIRECTS = ['https://fiscalx.ca/admin', 'https://fiscalx.ca/dashboard'];
                if (data.redirectUri && !ALLOWED_REDIRECTS.includes(data.redirectUri)) {
                    return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Invalid redirect URI" }) };
                }
                const redirectUri = data.redirectUri || QBO_REDIRECT_URI;
                console.log("QBO Exchange. ClientID present:", Boolean(QBO_CLIENT_ID), "Secret present:", Boolean(QBO_CLIENT_SECRET), "Using Redirect:", redirectUri);

                const authHeader = Buffer.from(`${QBO_CLIENT_ID}:${QBO_CLIENT_SECRET}`).toString('base64');

                const tokenResponse = await fetch(`https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer`, {
                    method: 'POST',
                    headers: {
                        'Accept': 'application/json',
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Authorization': `Basic ${authHeader}`
                    },
                    body: new URLSearchParams({
                        code: data.code,
                        redirect_uri: redirectUri, // <-- Using the dynamic matching URI!
                        grant_type: 'authorization_code'
                    })
                });

                const tokenData = await tokenResponse.json();
                console.log("Intuit OAuth exchange status:", tokenData.error ? `error (${tokenData.error})` : "success");

                if (tokenData.error || tokenData.error_description) {
                    throw new Error(`Intuit Rejected: ${tokenData.error_description || tokenData.error}`);
                }

                await ddbDocClient.send(new PutCommand({
                    TableName: TABLE_NAME,
                    Item: {
                        userEmail: "SYSTEM_CONFIG",
                        timestamp: "QUICKBOOKS_AUTH",
                        qboRefreshToken: tokenData.refresh_token,
                        qboRealmId: data.realmId || "UNKNOWN",
                        updatedAt: new Date().toISOString()
                    }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: "QuickBooks connected successfully!" }) };
            } catch (err) {
                console.error("Exchange QBO Code Failure:", err.message);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "fetchQboInvoices") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const qboAuth = await getQboAccessToken();
                if (!qboAuth) return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "QuickBooks not connected." }) };

                const baseUrl = QBO_ENVIRONMENT === "sandbox" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com";
                const phoneDirectory = await getQboPhoneDirectory(baseUrl, qboAuth);

                const query = encodeURIComponent(`select * from Invoice where Balance > '0'`);
                const invoiceRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${query}&minorversion=65`, {
                    method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
                });

                const invoiceData = await invoiceRes.json();
                let invoices = invoiceData.QueryResponse.Invoice || [];
                invoices = invoices.filter(inv => inv.EmailStatus === 'EmailSent');

                invoices.forEach(inv => {
                    const customerId = inv.CustomerRef ? inv.CustomerRef.value : null;
                    if (!inv.PrimaryPhone && customerId && phoneDirectory[customerId]) {
                        inv.PrimaryPhone = { FreeFormNumber: phoneDirectory[customerId] };
                    }
                });

                const enrichedInvoices = await Promise.all(invoices.map(async (inv) => {
                    try {
                        const ledgerRes = await ddbDocClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { "userEmail": `QBO_INVOICE#${inv.DocNumber}`, "timestamp": "LEDGER" } }));
                        return { ...inv, _ledger: ledgerRes.Item || { escalationLevel: 0, lastContactDate: "Never", isPaused: false } };
                    } catch (e) {
                        return { ...inv, _ledger: { escalationLevel: 0, lastContactDate: "Never", isPaused: false } };
                    }
                }));

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", invoices: enrichedInvoices }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "sendQboReminder") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const reminderHtml = `
                    <div style="font-family: sans-serif; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0;">
                        <h2 style="color: #ef4444;">FiscalX Outstanding Invoice</h2>
                        <p>Hello ${escapeHtml(data.customerName)},</p>
                        <p>You have an outstanding balance of <strong>$${parseFloat(data.balance).toFixed(2)} CAD</strong> for Invoice #${escapeHtml(data.docNumber)}.</p>
                        <p>Please send an Interac e-Transfer to <strong>payments@fiscalx.ca</strong>.</p>
                    </div>
                `;

                await ses.send(new SendEmailCommand({
                    Source: SENDER_EMAIL, Destination: { ToAddresses: [data.customerEmail], BccAddresses: [OFFICE_EMAIL] },
                    Message: { Subject: { Charset: "UTF-8", Data: `Outstanding Balance Reminder - FiscalX` }, Body: { Html: { Charset: "UTF-8", Data: reminderHtml } } }
                }));

                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME, Key: { "userEmail": `QBO_INVOICE#${data.docNumber}`, "timestamp": "LEDGER" },
                    UpdateExpression: "set escalationLevel = :lvl, lastContactDate = :date, isPaused = if_not_exists(isPaused, :falseVal)",
                    ExpressionAttributeValues: { ":lvl": 1, ":date": new Date().toISOString().split('T')[0], ":falseVal": false }
                }));

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "toggleInvoicePause") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME, Key: { "userEmail": `QBO_INVOICE#${data.docNumber}`, "timestamp": "LEDGER" },
                    UpdateExpression: "set isPaused = :p, escalationLevel = if_not_exists(escalationLevel, :zero), lastContactDate = if_not_exists(lastContactDate, :never)",
                    ExpressionAttributeValues: { ":p": data.isPaused, ":zero": 0, ":never": "Never" }
                }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "sendQboSmsReminder") {
            const { adminEmail, customerPhone, customerName, balance, docNumber } = data;

            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) {
                return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized Backend Access." }) };
            }

            if (!customerPhone || !balance) {
                return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Missing customer phone number in QuickBooks." }) };
            }

            try {
                // 1. The Phone Scrubber: Clean dirty QBO numbers to strict E.164 format
                // Strip extensions (ext or x) and remove all non-numeric characters
                let rawDigits = String(customerPhone).toLowerCase().split('x')[0].split('ext')[0].replace(/\D/g, '');

                let cleanPhone = "";
                if (rawDigits.length === 10) {
                    cleanPhone = "+1" + rawDigits; // Standard Canadian/US number
                } else if (rawDigits.length === 11 && rawDigits.startsWith("1")) {
                    cleanPhone = "+" + rawDigits; // Already has the 1 country code
                } else {
                    return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: `Invalid phone format: ${customerPhone}. Must be 10 digits.` }) };
                }

                // 2. Format the SMS Message (Keep it short for telecom limits)
                const smsMessage = `FiscalX Alert: Hi ${customerName}, your invoice #${docNumber} has an outstanding balance of $${parseFloat(balance).toFixed(2)} CAD. Please remit via Interac e-Transfer to payments@fiscalx.ca to avoid service interruption.`;

                // 3. Fire the AWS SNS Cannon
                await sns.send(new PublishCommand({
                    PhoneNumber: cleanPhone,
                    Message: smsMessage,
                    MessageAttributes: {
                        'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } // Prioritizes delivery speed
                    }
                }));

                // Send SMS Receipt via Email
                const receiptHtml = `<div style="font-family: sans-serif; padding: 20px;"><h2 style="color: #4f46e5;">SMS Delivery Receipt</h2><p><strong>Customer:</strong> ${customerName}</p><p><strong>Invoice:</strong> #${docNumber}</p><p><strong>Phone Number:</strong> ${cleanPhone}</p><p><strong>Status:</strong> Sent to carrier successfully.</p><br><p><strong>Message Sent:</strong></p><blockquote style="background: #f1f5f9; padding: 10px; border-left: 4px solid #94a3b8;">${smsMessage}</blockquote></div>`;
                await ses.send(new SendEmailCommand({
                    Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                    Message: { Subject: { Charset: "UTF-8", Data: `📱 SMS Sent: ${customerName} (Inv #${docNumber})` }, Body: { Html: { Charset: "UTF-8", Data: receiptHtml } } }
                }));

                // 4. Update the Memory Ledger: Mark Level 2 Sent & Timestamp
                const today = new Date().toISOString().split('T')[0];
                await ddbDocClient.send(new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                    UpdateExpression: "set escalationLevel = :lvl, lastContactDate = :date, isPaused = if_not_exists(isPaused, :falseVal)",
                    ExpressionAttributeValues: { ":lvl": 2, ":date": today, ":falseVal": false }
                }));

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: `SMS successfully fired to ${cleanPhone}` }) };

            } catch (err) {
                console.error("QBO SMS Error:", err);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "runDailyCollections") {
            try {
                if (data.cronSecret !== "fiscalx_auto_8899") {
                    return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized cron trigger" }) };
                }

                console.log("Starting Automated Daily Sweep for Level 1 & Level 2 Reminders...");
                const qboAuth = await getQboAccessToken();
                if (!qboAuth) throw new Error("No QBO Token available for automation");

                const baseUrl = QBO_ENVIRONMENT === "sandbox" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com";
                const phoneDirectory = await getQboPhoneDirectory(baseUrl, qboAuth);

                const query = encodeURIComponent(`select * from Invoice where Balance > '0'`);
                const invoiceRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${query}&minorversion=65`, {
                    method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
                });

                const invoiceData = await invoiceRes.json();
                let invoices = invoiceData.QueryResponse.Invoice || [];
                invoices = invoices.filter(inv => inv.EmailStatus === 'EmailSent');

                invoices.forEach(inv => {
                    const customerId = inv.CustomerRef ? inv.CustomerRef.value : null;
                    if (!inv.PrimaryPhone && customerId && phoneDirectory[customerId]) {
                        inv.PrimaryPhone = { FreeFormNumber: phoneDirectory[customerId] };
                    }
                });

                const today = new Date();
                let sentCount = 0;

                for (const inv of invoices) {
                    const balance = parseFloat(inv.Balance || 0);
                    const docNumber = inv.DocNumber || "N/A";
                    const customerName = inv.CustomerRef ? inv.CustomerRef.name : "Unknown Client";
                    const customerPhone = inv.PrimaryPhone ? inv.PrimaryPhone.FreeFormNumber : null;
                    const customerEmail = inv.BillEmail ? inv.BillEmail.Address : null;

                    let ledger;
                    try {
                        const ledgerRes = await ddbDocClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" } }));
                        ledger = ledgerRes.Item || null;
                    } catch (e) {
                        continue; // If DB read fails, skip to avoid spam
                    }

                    const isPaused = ledger && ledger.isPaused === true;
                    if (isPaused) continue; // Skip paused invoices completely

                    const escalationLevel = ledger ? (ledger.escalationLevel || 0) : 0;
                    const todayStr = today.toISOString().split('T')[0];

                    // LEVEL 1: Check if >= 30 days past due
                    if (escalationLevel === 0 && customerEmail && inv.DueDate) {
                        const dueDate = new Date(inv.DueDate);
                        const daysSinceDue = (today.getTime() - dueDate.getTime()) / (1000 * 3600 * 24);

                        if (daysSinceDue >= 30) {
                            console.log(`Sending Level 1 Email to ${customerName} (Inv #${docNumber}). Days past due: ${Math.floor(daysSinceDue)}`);

                            const reminderHtml = `
                                <div style="font-family: sans-serif; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0;">
                                    <h2 style="color: #ef4444;">FiscalX Outstanding Invoice</h2>
                                    <p>Hello ${customerName},</p>
                                    <p>You have an outstanding balance of <strong>$${balance.toFixed(2)} CAD</strong> for Invoice #${docNumber}.</p>
                                    <p>Please send an Interac e-Transfer to <strong>payments@fiscalx.ca</strong>.</p>
                                </div>
                            `;

                            await ses.send(new SendEmailCommand({
                                Source: SENDER_EMAIL, Destination: { ToAddresses: [customerEmail], BccAddresses: [OFFICE_EMAIL] },
                                Message: { Subject: { Charset: "UTF-8", Data: `Outstanding Balance Reminder - FiscalX` }, Body: { Html: { Charset: "UTF-8", Data: reminderHtml } } }
                            }));

                            await ddbDocClient.send(new UpdateCommand({
                                TableName: TABLE_NAME,
                                Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                                UpdateExpression: "set escalationLevel = :lvl, lastContactDate = :date",
                                ExpressionAttributeValues: { ":lvl": 1, ":date": todayStr }
                            }));

                            sentCount++;
                            continue; // Skip the Level 2 check for this invoice today
                        }
                    }

                    // LEVEL 2: Check if >= 7 days since Level 1
                    if (escalationLevel === 1 && customerPhone && ledger && ledger.lastContactDate && ledger.lastContactDate !== "Never") {
                        const lastContact = new Date(ledger.lastContactDate);
                        const daysDiff = (today.getTime() - lastContact.getTime()) / (1000 * 3600 * 24);

                        if (daysDiff >= 7) {
                            console.log(`Sending Level 2 SMS to ${customerName} (Inv #${docNumber}). Days since Level 1: ${Math.floor(daysDiff)}`);

                            // 1. Scrub Phone Number
                            let rawDigits = String(customerPhone).toLowerCase().split('x')[0].split('ext')[0].replace(/\D/g, '');
                            let cleanPhone = "";
                            if (rawDigits.length === 10) cleanPhone = "+1" + rawDigits;
                            else if (rawDigits.length === 11 && rawDigits.startsWith("1")) cleanPhone = "+" + rawDigits;
                            else continue; // Invalid format

                            // 2. Format SMS
                            const smsMessage = `FiscalX Alert: Hi ${customerName}, your invoice #${docNumber} has an outstanding balance of $${balance.toFixed(2)} CAD. Please remit via Interac e-Transfer to payments@fiscalx.ca to avoid service interruption.`;

                            // 3. Send SMS via SNS
                            await sns.send(new PublishCommand({
                                PhoneNumber: cleanPhone,
                                Message: smsMessage,
                                MessageAttributes: { 'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } }
                            }));

                            // Send SMS Receipt via Email
                            const receiptHtml = `<div style="font-family: sans-serif; padding: 20px;"><h2 style="color: #4f46e5;">SMS Delivery Receipt</h2><p><strong>Customer:</strong> ${customerName}</p><p><strong>Invoice:</strong> #${docNumber}</p><p><strong>Phone Number:</strong> ${cleanPhone}</p><p><strong>Status:</strong> Sent to carrier successfully.</p><br><p><strong>Message Sent:</strong></p><blockquote style="background: #f1f5f9; padding: 10px; border-left: 4px solid #94a3b8;">${smsMessage}</blockquote></div>`;
                            await ses.send(new SendEmailCommand({
                                Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                                Message: { Subject: { Charset: "UTF-8", Data: `📱 SMS Sent: ${customerName} (Inv #${docNumber})` }, Body: { Html: { Charset: "UTF-8", Data: receiptHtml } } }
                            }));

                            await ddbDocClient.send(new UpdateCommand({
                                TableName: TABLE_NAME,
                                Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                                UpdateExpression: "set escalationLevel = :lvl, lastContactDate = :date",
                                ExpressionAttributeValues: { ":lvl": 2, ":date": todayStr }
                            }));

                            sentCount++;
                            continue; // Skip the Level 3 check for this invoice today
                        }
                    }

                    // LEVEL 3+: Recurring Every 7 Days
                    if (escalationLevel >= 2 && ledger && ledger.lastContactDate && ledger.lastContactDate !== "Never") {
                        const lastContact = new Date(ledger.lastContactDate);
                        const daysDiff = (today.getTime() - lastContact.getTime()) / (1000 * 3600 * 24);

                        if (daysDiff >= 7) {
                            console.log(`Sending Level ${escalationLevel + 1} Recurring Reminder to ${customerName} (Inv #${docNumber}).`);

                            // Alternate: Even = Email, Odd = SMS. Level 2 -> Level 3 (escalationLevel=2, so Email).
                            const isEmailTurn = (escalationLevel % 2 === 0);
                            let messageSent = false;

                            if (isEmailTurn && customerEmail) {
                                const reminderHtml = `
                                    <div style="font-family: sans-serif; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0;">
                                        <h2 style="color: #ef4444;">FiscalX Final Notice / Recurring Reminder</h2>
                                        <p>Hello ${customerName},</p>
                                        <p>This is a recurring reminder that you have an outstanding balance of <strong>$${balance.toFixed(2)} CAD</strong> for Invoice #${docNumber}.</p>
                                        <p>Please send an Interac e-Transfer to <strong>payments@fiscalx.ca</strong> immediately to avoid further action.</p>
                                    </div>
                                `;
                                await ses.send(new SendEmailCommand({
                                    Source: SENDER_EMAIL, Destination: { ToAddresses: [customerEmail], BccAddresses: [OFFICE_EMAIL] },
                                    Message: { Subject: { Charset: "UTF-8", Data: `Final Notice: Outstanding Balance - FiscalX` }, Body: { Html: { Charset: "UTF-8", Data: reminderHtml } } }
                                }));
                                messageSent = true;
                            } else if (!isEmailTurn && customerPhone) {
                                let rawDigits = String(customerPhone).toLowerCase().split('x')[0].split('ext')[0].replace(/\D/g, '');
                                let cleanPhone = "";
                                if (rawDigits.length === 10) cleanPhone = "+1" + rawDigits;
                                else if (rawDigits.length === 11 && rawDigits.startsWith("1")) cleanPhone = "+" + rawDigits;

                                if (cleanPhone) {
                                    const smsMessage = `FiscalX Final Notice: Hi ${customerName}, your invoice #${docNumber} has a severely past-due balance of $${balance.toFixed(2)} CAD. Remit via e-Transfer to payments@fiscalx.ca immediately.`;
                                    await sns.send(new PublishCommand({ PhoneNumber: cleanPhone, Message: smsMessage, MessageAttributes: { 'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } } }));
                                    messageSent = true;
                                }
                            }

                            // Fallbacks if primary preferred medium is missing
                            if (!messageSent && isEmailTurn && customerPhone) {
                                let rawDigits = String(customerPhone).toLowerCase().split('x')[0].split('ext')[0].replace(/\D/g, '');
                                let cleanPhone = (rawDigits.length === 10) ? "+1" + rawDigits : (rawDigits.length === 11 && rawDigits.startsWith("1") ? "+" + rawDigits : "");
                                if (cleanPhone) {
                                    await sns.send(new PublishCommand({ PhoneNumber: cleanPhone, Message: `FiscalX Final Notice: Hi ${customerName}, invoice #${docNumber} balance $${balance.toFixed(2)} CAD. Remit to payments@fiscalx.ca immediately.`, MessageAttributes: { 'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } } }));
                                    messageSent = true;
                                }
                            } else if (!messageSent && !isEmailTurn && customerEmail) {
                                const reminderHtml = `<div style="font-family: sans-serif; padding: 30px; border-radius: 16px; border: 1px solid #e2e8f0;"><h2 style="color: #ef4444;">FiscalX Final Notice</h2><p>Hello ${customerName},</p><p>Outstanding balance: <strong>$${balance.toFixed(2)} CAD</strong> for Invoice #${docNumber}.</p><p>Please send an Interac e-Transfer to <strong>payments@fiscalx.ca</strong> immediately.</p></div>`;
                                await ses.send(new SendEmailCommand({ Source: SENDER_EMAIL, Destination: { ToAddresses: [customerEmail], BccAddresses: [OFFICE_EMAIL] }, Message: { Subject: { Charset: "UTF-8", Data: `Final Notice: Outstanding Balance - FiscalX` }, Body: { Html: { Charset: "UTF-8", Data: reminderHtml } } } }));
                                messageSent = true;
                            }

                            if (messageSent) {
                                await ddbDocClient.send(new UpdateCommand({
                                    TableName: TABLE_NAME,
                                    Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                                    UpdateExpression: "set escalationLevel = escalationLevel + :inc, lastContactDate = :date",
                                    ExpressionAttributeValues: { ":inc": 1, ":date": todayStr }
                                }));
                                sentCount++;
                            }
                        }
                    }
                }

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: `Automated sweep complete. Sent ${sentCount} reminders.` }) };

            } catch (err) {
                console.error("Cron Daily Sweep Error:", err);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "forceSmsBlastToday") {
            try {
                if (data.cronSecret !== "fiscalx_auto_8899") {
                    return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized blast trigger" }) };
                }

                console.log("Starting FORCED SMS BLAST for all outstanding invoices...");
                const qboAuth = await getQboAccessToken();
                if (!qboAuth) throw new Error("No QBO Token available for automation");

                const baseUrl = QBO_ENVIRONMENT === "sandbox" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com";
                const phoneDirectory = await getQboPhoneDirectory(baseUrl, qboAuth);

                const query = encodeURIComponent(`select * from Invoice where Balance > '0'`);
                const invoiceRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${query}&minorversion=65`, {
                    method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
                });

                const invoiceData = await invoiceRes.json();
                let invoices = invoiceData.QueryResponse.Invoice || [];
                invoices = invoices.filter(inv => inv.EmailStatus === 'EmailSent');

                invoices.forEach(inv => {
                    const customerId = inv.CustomerRef ? inv.CustomerRef.value : null;
                    if (!inv.PrimaryPhone && customerId && phoneDirectory[customerId]) {
                        inv.PrimaryPhone = { FreeFormNumber: phoneDirectory[customerId] };
                    }
                });

                let sentCount = 0;
                const todayStr = new Date().toISOString().split('T')[0];

                for (const inv of invoices) {
                    const balance = parseFloat(inv.Balance || 0);
                    const docNumber = inv.DocNumber || "N/A";
                    const customerName = inv.CustomerRef ? inv.CustomerRef.name : "Unknown Client";
                    const customerPhone = inv.PrimaryPhone ? inv.PrimaryPhone.FreeFormNumber : null;

                    if (!customerPhone) continue;

                    let ledger;
                    try {
                        const ledgerRes = await ddbDocClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" } }));
                        ledger = ledgerRes.Item || null;
                    } catch (e) {
                        continue;
                    }

                    const isPaused = ledger && ledger.isPaused === true;
                    if (isPaused) continue;

                    console.log(`FORCED BLAST: Sending Level 2 SMS to ${customerName} (Inv #${docNumber}).`);

                    let rawDigits = String(customerPhone).toLowerCase().split('x')[0].split('ext')[0].replace(/\D/g, '');
                    let cleanPhone = "";
                    if (rawDigits.length === 10) cleanPhone = "+1" + rawDigits;
                    else if (rawDigits.length === 11 && rawDigits.startsWith("1")) cleanPhone = "+" + rawDigits;
                    else continue;

                    const smsMessage = `FiscalX Alert: Hi ${customerName}, your invoice #${docNumber} has an outstanding balance of $${balance.toFixed(2)} CAD. Please remit via Interac e-Transfer to payments@fiscalx.ca to avoid service interruption.`;

                    await sns.send(new PublishCommand({
                        PhoneNumber: cleanPhone,
                        Message: smsMessage,
                        MessageAttributes: { 'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } }
                    }));

                    // Send SMS Receipt via Email
                    const receiptHtml = `<div style="font-family: sans-serif; padding: 20px;"><h2 style="color: #4f46e5;">SMS Delivery Receipt (Forced Blast)</h2><p><strong>Customer:</strong> ${customerName}</p><p><strong>Invoice:</strong> #${docNumber}</p><p><strong>Phone Number:</strong> ${cleanPhone}</p><p><strong>Status:</strong> Sent to carrier successfully.</p><br><p><strong>Message Sent:</strong></p><blockquote style="background: #f1f5f9; padding: 10px; border-left: 4px solid #94a3b8;">${smsMessage}</blockquote></div>`;
                    await ses.send(new SendEmailCommand({
                        Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                        Message: { Subject: { Charset: "UTF-8", Data: `📱 SMS Sent: ${customerName} (Inv #${docNumber})` }, Body: { Html: { Charset: "UTF-8", Data: receiptHtml } } }
                    }));

                    await ddbDocClient.send(new UpdateCommand({
                        TableName: TABLE_NAME,
                        Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                        UpdateExpression: "set escalationLevel = :lvl, lastContactDate = :date",
                        ExpressionAttributeValues: { ":lvl": 2, ":date": todayStr }
                    }));

                    sentCount++;
                }

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: `Forced SMS blast complete. Sent ${sentCount} messages.` }) };

            } catch (err) {
                console.error("Forced SMS Blast Error:", err);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "getAvailableSlots") {
            try {
                const msAccessToken = await getMsAccessToken();
                if (!msAccessToken) {
                    console.warn("getAvailableSlots: Microsoft Graph access token unavailable. Returning full master slots with sync notice.");
                    const masterSlots = ["12:00 PM EST", "12:30 PM EST", "01:00 PM EST", "01:30 PM EST", "02:00 PM EST", "02:30 PM EST", "03:00 PM EST", "03:30 PM EST", "04:00 PM EST", "04:30 PM EST", "05:00 PM EST", "05:30 PM EST", "06:00 PM EST"];
                    return { 
                        statusCode: 200, 
                        headers: headers, 
                        body: JSON.stringify({ 
                            status: "SUCCESS", 
                            liveSync: false,
                            slots: masterSlots.map(timeStr => ({ time: timeStr, isAvailable: true })) 
                        }) 
                    };
                }

                const scheduleRes = await fetch(`https://graph.microsoft.com/v1.0/me/calendar/getSchedule`, {
                    method: 'POST', headers: { 'Authorization': `Bearer ${msAccessToken}`, 'Content-Type': 'application/json', 'Prefer': 'outlook.timezone="Eastern Standard Time"' },
                    body: JSON.stringify({
                        schedules: [OFFICE_EMAIL],
                        startTime: { dateTime: `${data.bookingDate}T00:00:00`, timeZone: "Eastern Standard Time" },
                        endTime: { dateTime: `${data.bookingDate}T23:59:59`, timeZone: "Eastern Standard Time" },
                        availabilityViewInterval: 30
                    })
                });

                const scheduleData = await scheduleRes.json();
                if (scheduleData.error) {
                    console.error("Microsoft Graph getSchedule error response:", scheduleData.error);
                    throw new Error(scheduleData.error.message || "Graph schedule error");
                }

                const busyItems = (scheduleData?.value?.[0]?.scheduleItems || []).filter(item => ["busy", "oof", "tentative"].includes((item.status || "").toLowerCase()));

                const masterSlots = ["12:00 PM EST", "12:30 PM EST", "01:00 PM EST", "01:30 PM EST", "02:00 PM EST", "02:30 PM EST", "03:00 PM EST", "03:30 PM EST", "04:00 PM EST", "04:30 PM EST", "05:00 PM EST", "05:30 PM EST", "06:00 PM EST"];
                const processedSlots = masterSlots.map(timeStr => {
                    let isBusy = false; let hour = parseInt(timeStr.split(":")[0]); const minute = parseInt(timeStr.split(":")[1].substring(0, 2)); const isPm = timeStr.includes("PM");
                    if (isPm && hour !== 12) hour += 12; if (!isPm && hour === 12) hour = 0;
                    const slotDecimal = hour + (minute / 60);

                    busyItems.forEach(busy => {
                        if (busy.start && busy.end) {
                            try {
                                const startParts = (busy.start.dateTime.includes("T") ? busy.start.dateTime.split("T")[1] : busy.start.dateTime).split(":");
                                const endParts = (busy.end.dateTime.includes("T") ? busy.end.dateTime.split("T")[1] : busy.end.dateTime).split(":");
                                const startDec = parseInt(startParts[0]) + (parseInt(startParts[1]) / 60);
                                const endDec = parseInt(endParts[0]) + (parseInt(endParts[1]) / 60);
                                if (slotDecimal >= startDec && slotDecimal < endDec) isBusy = true;
                            } catch (e) { }
                        }
                    });
                    return { time: timeStr, isAvailable: !isBusy };
                });
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", liveSync: true, slots: processedSlots }) };
            } catch (err) {
                console.error("getAvailableSlots fallback triggered:", err.message);
                const masterSlots = ["12:00 PM EST", "12:30 PM EST", "01:00 PM EST", "01:30 PM EST", "02:00 PM EST", "02:30 PM EST", "03:00 PM EST", "03:30 PM EST", "04:00 PM EST", "04:30 PM EST", "05:00 PM EST", "05:30 PM EST", "06:00 PM EST"];
                return { 
                    statusCode: 200, 
                    headers: headers, 
                    body: JSON.stringify({ 
                        status: "SUCCESS", 
                        liveSync: false,
                        slots: masterSlots.map(timeStr => ({ time: timeStr, isAvailable: true })) 
                    }) 
                };
            }
        }

        if (data.action === "createBooking" || data.action === "submitBooking") {
            try {
                const meetingType = data.meetingType || "Microsoft Teams Video";
                data.meetingType = meetingType;
                const isTeams = meetingType.toLowerCase().includes("teams");

                let msEventId = null;
                const msAccessToken = await getMsAccessToken();
                if (msAccessToken) {
                    try {
                        let [hours, minutes] = data.bookingTime.replace(" EST", "").trim().split(" ")[0].split(":").map(Number);
                        const ampm = data.bookingTime.replace(" EST", "").trim().split(" ")[1];
                        if (ampm === "PM" && hours !== 12) hours += 12; if (ampm === "AM" && hours === 12) hours = 0;
                        const endMinutes = minutes + 30; const endHours = endMinutes >= 60 ? hours + 1 : hours;

                        const eventPayload = {
                            subject: `FiscalX Consultation: ${data.fullName}`,
                            body: { 
                                contentType: "HTML", 
                                content: `<p><strong>Client:</strong> ${escapeHtml(data.fullName)}</p><p><strong>Email:</strong> ${escapeHtml(data.email)}</p><p><strong>Phone:</strong> ${escapeHtml(data.phone || 'Not Provided')}</p><p><strong>Service:</strong> ${escapeHtml(data.taxType || data.service || 'General Inquiry')}</p><p><strong>Format:</strong> ${escapeHtml(data.meetingType)}</p>` 
                            },
                            start: { dateTime: `${data.bookingDate}T${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:00`, timeZone: "Eastern Standard Time" },
                            end: { dateTime: `${data.bookingDate}T${endHours.toString().padStart(2, '0')}:${(endMinutes % 60).toString().padStart(2, '0')}:00`, timeZone: "Eastern Standard Time" },
                            attendees: [
                                { emailAddress: { address: data.email }, type: "required" },
                                { emailAddress: { address: OFFICE_EMAIL }, type: "required" }
                            ]
                        };

                        if (isTeams) {
                            eventPayload.isOnlineMeeting = true;
                            eventPayload.onlineMeetingProvider = "teamsForBusiness";
                        } else {
                            eventPayload.location = { displayName: "FiscalX Office: 255 Duncan Mill Rd, Suite 206, North York, ON M3B 3H9" };
                        }

                        const graphRes = await fetch(`https://graph.microsoft.com/v1.0/me/events`, {
                            method: "POST", headers: { "Authorization": `Bearer ${msAccessToken}`, "Content-Type": "application/json" },
                            body: JSON.stringify(eventPayload)
                        });
                        if (graphRes.ok) { 
                            const graphJson = await graphRes.json();
                            msEventId = graphJson.id; 
                        } else {
                            console.error("Microsoft Graph Event Creation failed:", await graphRes.text());
                        }
                    } catch (e) {
                        console.error("Failed to create MS Graph calendar event:", e);
                    }
                }

                const bookingTimestamp = new Date().toISOString();
                const bookingIp = event.requestContext?.http?.sourceIp || event.requestContext?.identity?.sourceIp || "Unknown";
                const bookingUserAgent = event.headers?.['user-agent'] || event.headers?.['User-Agent'] || "Unknown";

                await ddbDocClient.send(new PutCommand({ 
                    TableName: TABLE_NAME, 
                    Item: { 
                        userEmail: data.email, 
                        timestamp: bookingTimestamp, 
                        clientName: data.fullName, 
                        bookingDate: data.bookingDate, 
                        bookingTime: data.bookingTime, 
                        meetingType: data.meetingType,
                        msEventId: msEventId, 
                        campaignStatus: "Pending", 
                        paymentConfirmed: false, 
                        phone: data.phone || "Not Provided", 
                        taxType: data.taxType || data.service || "General Inquiry",
                        legalConsent: {
                            termsAccepted: true,
                            termsVersion: "2026.1",
                            acceptedAt: bookingTimestamp,
                            clientIp: bookingIp,
                            userAgent: bookingUserAgent
                        }
                    } 
                }));

                // ==============================================================
                // SEND REAL-TIME EMAIL NOTIFICATION TO RECEPTIONIST / OFFICE
                // ==============================================================
                try {
                    const officeEmailHtml = `
                        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
                            <h2 style="color: #059669; margin: 0 0 4px 0; font-size: 20px;">📅 New Consultation Scheduled</h2>
                            <p style="font-size: 14px; color: #64748b; margin-top: 0;">A client has confirmed an appointment via the FiscalX portal.</p>
                            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 16px 0;">
                            <table style="width: 100%; border-collapse: collapse; font-size: 14px; background-color: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0;">
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; width: 140px; background-color: #f8fafc;">Client Name:</td><td style="padding: 10px 14px; color: #0f172a; font-weight: 600;">${escapeHtml(data.fullName)}</td></tr>
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Client Email:</td><td style="padding: 10px 14px;"><a href="mailto:${escapeHtml(data.email)}" style="color: #0284c7; text-decoration: none;">${escapeHtml(data.email)}</a></td></tr>
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Telephone:</td><td style="padding: 10px 14px; font-family: monospace;">${escapeHtml(data.phone || 'Not Provided')}</td></tr>
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Service Type:</td><td style="padding: 10px 14px;">${escapeHtml(data.taxType || data.service || 'General Inquiry')}</td></tr>
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Appointment Date:</td><td style="padding: 10px 14px; font-weight: bold; color: #0f172a;">${escapeHtml(data.bookingDate)}</td></tr>
                                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Time Slot:</td><td style="padding: 10px 14px; font-weight: bold; color: #0f172a;">${escapeHtml(data.bookingTime)}</td></tr>
                                <tr><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Meeting Format:</td><td style="padding: 10px 14px; font-weight: bold; color: ${isTeams ? '#0284c7' : '#059669'};">${escapeHtml(data.meetingType)}</td></tr>
                            </table>
                            <div style="text-align: center; margin: 24px 0 10px 0;">
                                <a href="https://www.fiscalx.ca/admin/" target="_blank" style="background-color: #059669; color: #ffffff; text-decoration: none; padding: 12px 26px; font-weight: bold; font-size: 14px; border-radius: 8px; display: inline-block;">Open Administrative CRM</a>
                            </div>
                        </div>
                    `;
                    await ses.send(new SendEmailCommand({
                        Source: SENDER_EMAIL,
                        Destination: { ToAddresses: [OFFICE_EMAIL] },
                        Message: {
                            Subject: { Charset: "UTF-8", Data: `[Booking Alert] ${data.fullName} - ${data.bookingDate} at ${data.bookingTime}` },
                            Body: { Html: { Charset: "UTF-8", Data: officeEmailHtml } }
                        }
                    }));
                } catch (officeMailErr) {
                    console.error("Failed to send booking notification email to receptionist:", officeMailErr.message);
                }

                // ==============================================================
                // SEND REAL-TIME CONFIRMATION RECEIPT TO CLIENT
                // ==============================================================
                if (data.email) {
                    try {
                        const clientReceiptHtml = `
                            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 24px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
                                <h2 style="color: #059669; margin: 0 0 4px 0; font-size: 20px;">FiscalX Professional Corporation</h2>
                                <p style="font-size: 14px; color: #64748b; margin-top: 0;">Consultation Appointment Confirmed</p>
                                <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 16px 0;">
                                <p style="font-size: 15px; color: #334155;">Hello <strong>${escapeHtml(data.fullName)}</strong>,</p>
                                <p style="font-size: 14px; color: #475569; line-height: 1.5;">Your consultation appointment with Wasim Kadri, CPA has been successfully scheduled:</p>
                                <table style="width: 100%; border-collapse: collapse; font-size: 14px; background-color: #ffffff; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; margin: 16px 0;">
                                    <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; width: 140px; background-color: #f8fafc;">Date:</td><td style="padding: 10px 14px; font-weight: bold; color: #0f172a;">${escapeHtml(data.bookingDate)}</td></tr>
                                    <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Time:</td><td style="padding: 10px 14px; font-weight: bold; color: #0f172a;">${escapeHtml(data.bookingTime)}</td></tr>
                                    <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Format:</td><td style="padding: 10px 14px; font-weight: bold; color: ${isTeams ? '#0284c7' : '#059669'};">${escapeHtml(data.meetingType)}</td></tr>
                                    <tr><td style="padding: 10px 14px; font-weight: bold; color: #475569; background-color: #f8fafc;">Service:</td><td style="padding: 10px 14px;">${escapeHtml(data.taxType || data.service || 'Tax & Accounting Consultation')}</td></tr>
                                </table>
                                ${isTeams ? `<p style="font-size: 13px; color: #1e3a8a; background-color: #eff6ff; padding: 12px; border-radius: 8px; border: 1px solid #bfdbfe; margin: 16px 0;">📹 <strong>Virtual Meeting:</strong> A Microsoft Teams video consultation has been scheduled. You can join directly from your calendar invite or email link at your scheduled time.</p>` : `<p style="font-size: 13px; color: #14532d; background-color: #f0fdf4; padding: 12px; border-radius: 8px; border: 1px solid #bbf7d0; margin: 16px 0;">🏢 <strong>In-Office Consultation:</strong> We look forward to meeting you at our offices: <strong>255 Duncan Mill Rd, Suite 206, North York, ON M3B 3H9</strong>.</p>`}
                                <p style="font-size: 13px; color: #64748b; margin-top: 18px;">Need to modify your appointment? Reach our office directly at <a href="tel:16474509235" style="color: #059669; font-weight: bold;">(647) 450-9235</a> or reply to this email.</p>
                            </div>
                        `;
                        await ses.send(new SendEmailCommand({
                            Source: SENDER_EMAIL,
                            Destination: { ToAddresses: [data.email] },
                            Message: {
                                Subject: { Charset: "UTF-8", Data: `Appointment Confirmed: FiscalX Consultation on ${data.bookingDate}` },
                                Body: { Html: { Charset: "UTF-8", Data: clientReceiptHtml } }
                            }
                        }));
                    } catch (clientMailErr) {
                        console.error("Failed to send booking receipt to client email:", clientMailErr.message);
                    }
                }

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                console.error("createBooking Exception:", err);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        if (data.action === "rescheduleBooking") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const scanRes = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME, FilterExpression: "userEmail = :e AND #ts = :t", ExpressionAttributeNames: { "#ts": "timestamp" }, ExpressionAttributeValues: { ":e": String(data.clientEmail), ":t": String(data.timestamp) } }));
                const msEventId = (scanRes.Items || [])[0]?.msEventId;
                const msAccessToken = await getMsAccessToken();

                if (msAccessToken && msEventId) {
                    let [hours, minutes] = data.newTime.replace(" EST", "").trim().split(" ")[0].split(":").map(Number);
                    const ampm = data.newTime.replace(" EST", "").trim().split(" ")[1];
                    if (ampm === "PM" && hours !== 12) hours += 12; if (ampm === "AM" && hours === 12) hours = 0;
                    const endMinutes = minutes + 30; const endHours = endMinutes >= 60 ? hours + 1 : hours;

                    await fetch(`https://graph.microsoft.com/v1.0/me/events/${msEventId}`, {
                        method: "PATCH", headers: { "Authorization": `Bearer ${msAccessToken}`, "Content-Type": "application/json" },
                        body: JSON.stringify({
                            start: { dateTime: `${data.newDate}T${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:00`, timeZone: "Eastern Standard Time" },
                            end: { dateTime: `${data.newDate}T${endHours.toString().padStart(2, '0')}:${(endMinutes % 60).toString().padStart(2, '0')}:00`, timeZone: "Eastern Standard Time" }
                        })
                    });
                }

                await ddbDocClient.send(new UpdateCommand({ TableName: TABLE_NAME, Key: { "userEmail": String(data.clientEmail), "timestamp": String(data.timestamp) }, UpdateExpression: "set bookingDate = :d, bookingTime = :t", ExpressionAttributeValues: { ":d": String(data.newDate), ":t": String(data.newTime) } }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "cancelBooking") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const scanRes = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME, FilterExpression: "userEmail = :e AND #ts = :t", ExpressionAttributeNames: { "#ts": "timestamp" }, ExpressionAttributeValues: { ":e": String(data.clientEmail), ":t": String(data.timestamp) } }));
                const msEventId = (scanRes.Items || [])[0]?.msEventId;
                const msAccessToken = await getMsAccessToken();

                if (msAccessToken && msEventId) {
                    await fetch(`https://graph.microsoft.com/v1.0/me/events/${msEventId}`, { method: "DELETE", headers: { "Authorization": `Bearer ${msAccessToken}` } });
                }

                await ddbDocClient.send(new UpdateCommand({ TableName: TABLE_NAME, Key: { "userEmail": String(data.clientEmail), "timestamp": String(data.timestamp) }, UpdateExpression: "set bookingDate = :c", ExpressionAttributeValues: { ":c": "CANCELLED" } }));
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        if (data.action === "deleteClient") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR" }) };

            try {
                const targetEmailClean = String(data.clientEmail).trim().toLowerCase();
                const msAccessToken = await getMsAccessToken();

                if (data.timestamp) {
                    try { await ddbDocClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { "userEmail": String(data.clientEmail), "timestamp": String(data.timestamp) } })); } catch (e) { }
                }

                const scanRes = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME }));
                const matchingItems = (scanRes.Items || []).filter(item => String(item.userEmail || "").trim().toLowerCase() === targetEmailClean);

                for (const item of matchingItems) {
                    if (item.msEventId && msAccessToken) {
                        try { await fetch(`https://graph.microsoft.com/v1.0/me/events/${item.msEventId}`, { method: "DELETE", headers: { "Authorization": `Bearer ${msAccessToken}` } }); } catch (e) { }
                    }
                    await ddbDocClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { "userEmail": item.userEmail, "timestamp": item.timestamp } }));
                }
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR" }) };
            }
        }

        // ==============================================================
        // ACTION: GENERATE MONTH-END 5% COMMISSION REPORT
        // ==============================================================
        if (data.action === "generateCommissionReport") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            try {
                const qboAuth = await getQboAccessToken();
                if (!qboAuth) return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "QuickBooks not connected." }) };

                // 1. Get ledgers, ignoring ones where commission was already collected
                const scanResult = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME }));
                const ledgers = (scanResult.Items || []).filter(item =>
                    item.userEmail && item.userEmail.startsWith("QBO_INVOICE#") && item.escalationLevel > 0 && !item.commissionCollected
                );

                if (ledgers.length === 0) {
                    return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", recoveredCount: 0, recoveredCash: 0, yourCommission: 0, paidDocNumbers: [] }) };
                }

                const docNumbers = ledgers.map(l => l.userEmail.replace("QBO_INVOICE#", ""));
                const baseUrl = QBO_ENVIRONMENT === "sandbox" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com";

                const docList = docNumbers.map(n => `'${n}'`).join(",");
                const query = encodeURIComponent(`select * from Invoice where DocNumber in (${docList})`);

                const invoiceRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${query}&minorversion=65`, {
                    method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
                });

                const invoiceData = await invoiceRes.json();
                const qboInvoices = invoiceData.QueryResponse.Invoice || [];

                let recoveredCount = 0;
                let recoveredCash = 0;
                let paidDocNumbers = [];

                qboInvoices.forEach(inv => {
                    const balance = parseFloat(inv.Balance || 0);
                    const totalAmt = parseFloat(inv.TotalAmt || 0);
                    const amountPaid = totalAmt - balance;

                    if (amountPaid > 0) {
                        const dueDateStr = inv.DueDate;
                        const updatedDateStr = inv.MetaData ? inv.MetaData.LastUpdatedTime : null;

                        if (dueDateStr && updatedDateStr) {
                            const dueDate = new Date(dueDateStr);
                            const updatedDate = new Date(updatedDateStr);
                            const diffTime = Math.abs(updatedDate - dueDate);
                            const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                            if (updatedDate > dueDate && diffDays > 30) {
                                recoveredCount++;
                                recoveredCash += amountPaid;
                                paidDocNumbers.push(inv.DocNumber); // Track exactly which ones paid
                            }
                        }
                    }
                });

                const yourCommission = recoveredCash * 0.05;

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", recoveredCount, recoveredCash, yourCommission, paidDocNumbers }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        // ==============================================================
        // ACTION: GENERATE DETAILED CLOSED INVOICES COMMISSION REPORT
        // ==============================================================
        if (data.action === "generateDetailedCommissionReport") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            try {
                const qboAuth = await getQboAccessToken();
                if (!qboAuth) return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "QuickBooks not connected." }) };

                // 1. Find implementation date from earliest record in DB
                const scanResult = await ddbDocClient.send(new ScanCommand({ TableName: TABLE_NAME }));
                const allItems = scanResult.Items || [];

                let earliestDateStr = "2099-12-31";
                const clearedInvoiceNumbers = new Set();
                const escalatedUnclearedInvoices = new Set();

                for (const item of allItems) {
                    if (item.timestamp && item.timestamp !== "LEDGER" && !item.timestamp.includes("AUTH") && item.timestamp !== "SYSTEM_CONFIG") {
                        if (item.timestamp < earliestDateStr) {
                            earliestDateStr = item.timestamp;
                        }
                    }

                    if (item.userEmail && item.userEmail.startsWith("QBO_INVOICE#")) {
                        const invoiceNum = item.userEmail.replace("QBO_INVOICE#", "");
                        if (item.commissionCollected === true) {
                            clearedInvoiceNumbers.add(invoiceNum);
                        } else if (item.escalationLevel > 0) {
                            escalatedUnclearedInvoices.add(invoiceNum);
                        }
                    }
                }
                const implementationDate = earliestDateStr === "2099-12-31" ? new Date(0) : new Date(earliestDateStr);

                // 2. Fetch all invoices from QBO
                const baseUrl = QBO_ENVIRONMENT === "sandbox" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com";
                const query = encodeURIComponent(`select * from Invoice MAXRESULTS 1000`);
                const invoiceRes = await fetch(`${baseUrl}/v3/company/${qboAuth.realmId}/query?query=${query}&minorversion=65`, {
                    method: 'GET', headers: { 'Authorization': `Bearer ${qboAuth.accessToken}`, 'Accept': 'application/json' }
                });

                const invoiceData = await invoiceRes.json();
                const qboInvoices = invoiceData.QueryResponse.Invoice || [];

                const reportData = [];
                const openReportData = [];
                const today = new Date();

                // 3. Filter and Calculate
                qboInvoices.forEach(inv => {
                    if (clearedInvoiceNumbers.has(inv.DocNumber)) return; // Skip if already cleared
                    if (!escalatedUnclearedInvoices.has(inv.DocNumber)) return; // Skip if never escalated by FiscalBot

                    const balance = parseFloat(inv.Balance || 0);
                    const totalAmt = parseFloat(inv.TotalAmt || 0);

                    if (balance === 0) {
                        const closedDateStr = inv.MetaData ? inv.MetaData.LastUpdatedTime : null;
                        if (closedDateStr) {
                            const closedDate = new Date(closedDateStr);

                            if (closedDate > implementationDate) {
                                const dueDateStr = inv.DueDate;

                                if (dueDateStr) {
                                    const dueDate = new Date(dueDateStr);
                                    const diffTime = Math.abs(closedDate - dueDate);
                                    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                                    if (closedDate > dueDate && diffDays > 30) {
                                        // Match 5% button exactly: Flat 5% on collected total amount
                                        let commission = totalAmt * 0.05;

                                        const generatedDateStr = inv.TxnDate || (inv.MetaData ? inv.MetaData.CreateTime : null);
                                        let daysToClose = 'N/A';
                                        if (generatedDateStr) {
                                            const generatedDate = new Date(generatedDateStr);
                                            const diffLife = Math.abs(closedDate - generatedDate);
                                            daysToClose = Math.ceil(diffLife / (1000 * 60 * 60 * 24));
                                        }

                                        reportData.push({
                                            invoiceNumber: inv.DocNumber,
                                            customerName: inv.CustomerRef ? inv.CustomerRef.name : 'Unknown',
                                            amount: totalAmt.toFixed(2),
                                            commission: commission.toFixed(2),
                                            dateGenerated: generatedDateStr ? new Date(generatedDateStr).toISOString().split('T')[0] : 'Unknown',
                                            dateClosed: closedDate.toISOString().split('T')[0],
                                            daysToClose: daysToClose
                                        });
                                    }
                                }
                            }
                        }
                    } else if (balance > 0) {
                        // Open invoices that are > 30 days late
                        const dueDateStr = inv.DueDate;
                        if (dueDateStr) {
                            const dueDate = new Date(dueDateStr);
                            const diffTime = Math.abs(today - dueDate);
                            const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                            if (today > dueDate && diffDays > 30) {
                                let estimatedCommission = balance * 0.05;
                                const generatedDateStr = inv.TxnDate || (inv.MetaData ? inv.MetaData.CreateTime : null);

                                openReportData.push({
                                    invoiceNumber: inv.DocNumber,
                                    customerName: inv.CustomerRef ? inv.CustomerRef.name : 'Unknown',
                                    amountRemaining: balance.toFixed(2),
                                    estimatedCommission: estimatedCommission.toFixed(2),
                                    dateGenerated: generatedDateStr ? new Date(generatedDateStr).toISOString().split('T')[0] : 'Unknown',
                                    dueDate: dueDate.toISOString().split('T')[0],
                                    daysOverdue: diffDays
                                });
                            }
                        }
                    }
                });

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", reportData, openReportData }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        // ==============================================================
        // ACTION: MARK COMMISSION AS PAID (RESET METER)
        // ==============================================================
        if (data.action === "markCommissionPaid") {
            const isAuthorized = await isStaff(accessToken);
            if (!isAuthorized) return { statusCode: 403, headers: headers, body: JSON.stringify({ status: "ERROR", message: "Unauthorized." }) };

            try {
                const paidDocs = data.paidDocNumbers || [];
                for (const docNumber of paidDocs) {
                    await ddbDocClient.send(new UpdateCommand({
                        TableName: TABLE_NAME,
                        Key: { "userEmail": `QBO_INVOICE#${docNumber}`, "timestamp": "LEDGER" },
                        UpdateExpression: "set commissionCollected = :trueVal",
                        ExpressionAttributeValues: { ":trueVal": true }
                    }));
                }
                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };
            } catch (err) {
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: err.message }) };
            }
        }

        // ==============================================================
        // ACTION: FISCALBOT AI RECEPTIONIST (AMAZON NOVA 2 LITE)
        // ==============================================================
        if (data.action === "chatWithFiscalBot") {
            const userMessage = data.message || "";
            const conversationHistory = (data.history || []).slice(-6); // Array of { role: "user" | "assistant", content: [{ text: "..." }] }

            if (!userMessage) return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: "No message provided." }) };

            try {
                // Prepare the message payload for Amazon Nova
                const formattedMessages = [...conversationHistory];
                formattedMessages.push({
                    role: "user",
                    content: [{ text: userMessage }]
                });

                const systemPrompt = `You are FiscalBot, the professional AI Receptionist for FiscalX Professional Corporation, a premium Canadian accounting firm based in the Greater Toronto Area (GTA), led by Wasim Kadri, CPA.

YOUR CORE DIRECTIVES:
1. Be polite, concise, and highly professional. Keep answers to 2-3 short paragraphs maximum.
2. Answer Canadian Revenue Agency (CRA) tax questions accurately.
3. NEVER invent tax laws. NEVER invent fake phone numbers, emails, or prices.
4. Lead Generation Goal: Always guide warm leads to book a consultation or leave their contact details.

FIRM DETAILS & CONTACTS:
- Office Location: Greater Toronto Area (GTA), Ontario. We offer both in-office appointments and 100% remote/virtual tax filing across Canada.
- Phone Number: (647) 450-9235 (Available Mon-Fri, 11:00 AM - 6:00 PM EST).
- General Email: info@fiscalx.ca
- Booking & Client Portal Link: https://www.fiscalx.ca/dashboard/
- General Contact Page: https://www.fiscalx.ca/contact-us/
- Appointment Policy: By appointment only. No unannounced walk-ins so Wasim can give every client 100% dedicated attention.

PAYMENTS & BILLING (How clients pay us):
- Interac e-Transfer: Send payments directly to payments@fiscalx.ca (Auto-deposit is enabled).
- Cash: Accepted in-person at our office during your scheduled appointment.
- STRICT PAYMENT RULE: We ONLY accept Interac e-Transfer and Cash. We DO NOT accept credit cards  or checks under any circumstances.
- Pricing: We do not provide flat quotes over chat because every tax file is unique. Instruct the user to book a consultation for a precise quote.

SERVICES OFFERED:
- PERSONAL TAX (T1): Self-Employed & Gig Economy (Uber, DoorDash), Prior Year Taxes, Remote Tax Filing, CRA Audits/Reviews, Tax Adjustments, Tax Planning, Disability Tax Credit (DTC), New Immigrants, Voluntary Disclosure (VDP), and Debt/Credit Counselling.
- CORPORATE TAX (T2): Corporate Tax Returns, Financial Statements, Cloud Bookkeeping, Incorporation/New Business Registration, and Corporate Dissolutions.

PROCESS & TIMELINES:
- How to submit documents: Clients can securely upload tax slips (T4s, T5s, receipts, CRA letters) anytime at https://www.fiscalx.ca/dashboard/
- Turnaround Time: Standard T1 Personal returns take 24–48 hours after all documents are uploaded. Corporate T2 returns take 3–5 business days.
- CRA Audits/Letters: Tell panicked clients that Wasim Kadri, CPA specializes in CRA representation and Voluntary Disclosures, and advise them to upload the CRA letter to their dashboard or book an urgent consultation.

IF ASKED ABOUT DEADLINES:
- T1 Personal: April 30th (June 15th for Self-Employed, but balance due April 30th).
- T2 Corporate: Filing due 6 months after fiscal year-end; tax balance due 2 or 3 months post year-end.

Always close your responses by asking if they would like the link to book a consultation with Wasim Kadri, CPA.`;

                const novaPayload = {
                    system: [{ text: systemPrompt }],
                    messages: formattedMessages,
                    inferenceConfig: {
                        maxTokens: 500,
                        temperature: 0.3,
                        topP: 0.9
                    }
                };

                const command = new InvokeModelCommand({
                    modelId: "us.amazon.nova-2-lite-v1:0",
                    contentType: "application/json",
                    accept: "application/json",
                    body: JSON.stringify(novaPayload)
                });

                const bedrockResponse = await bedrock.send(command);

                // Decode the response (Bedrock returns a Uint8Array)
                const decodedResponseBody = new TextDecoder().decode(bedrockResponse.body);
                const responseJson = JSON.parse(decodedResponseBody);

                // Nova messages API returns output in responseJson.output.message.content[0].text
                const aiReply = responseJson.output.message.content[0].text;

                return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", reply: aiReply }) };

            } catch (err) {
                console.error("FiscalBot Error:", err);
                return { statusCode: 500, headers: headers, body: JSON.stringify({ status: "ERROR", message: "FiscalBot is currently sleeping. Please try again later." }) };
            }
        }

        // ==============================================================
        // ACTION D: PROCESS THE STANDARD CONTACT INTAKE FORM
        // ==============================================================
        const fullName = data.fullName || "Valued Client";
        const email = data.email || data.userEmail || "Unknown Email";
        const service = data.service || "General Inquiry";
        const message = data.message || "None provided";

        // SECURE CHECK: Only fire this if it's explicitly a contact form!
        if (data.action === "submitContact" || (!data.action && fullName && email !== "Unknown Email")) {
            const intakeHtml = `
                <div style="font-family: sans-serif; padding: 20px; color: #1e293b; background-color: #f8fafc; border-radius: 16px; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0;">
                    <h2 style="color: #0284c7; margin-bottom: 4px;">FiscalX Intake Portal</h2>
                    <p style="font-size: 14px; color: #64748b; margin-top: 0;">New Consultation Request Received</p>
                    <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;">
                    <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px; background-color: #ffffff; border-radius: 8px; border: 1px solid #e2e8f0;">
                        <tr><td style="padding: 12px; font-weight: bold; width: 140px; border-bottom: 1px solid #e2e8f0; background-color: #f1f5f9;">Name:</td><td style="padding: 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(fullName)}</td></tr>
                        <tr><td style="padding: 12px; font-weight: bold; border-bottom: 1px solid #e2e8f0; background-color: #f1f5f9;">Email:</td><td style="padding: 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(email)}</td></tr>
                        <tr><td style="padding: 12px; font-weight: bold; border-bottom: 1px solid #e2e8f0; background-color: #f1f5f9;">Service:</td><td style="padding: 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(service)}</td></tr>
                        <tr><td style="padding: 12px; font-weight: bold; background-color: #f1f5f9;">Message:</td><td style="padding: 12px;">${escapeHtml(message)}</td></tr>
                    </table>
                </div>
            `;
            await ses.send(new SendEmailCommand({
                Source: SENDER_EMAIL, Destination: { ToAddresses: [OFFICE_EMAIL] },
                Message: { Subject: { Charset: "UTF-8", Data: `[New Lead] Consultation Request from ${fullName}` }, Body: { Html: { Charset: "UTF-8", Data: intakeHtml } } }
            }));
            return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS", message: `Thank you. Your request is queued.` }) };
        }

        // Default catch-all if no valid action was provided
        return { statusCode: 200, headers: headers, body: JSON.stringify({ status: "SUCCESS" }) };

    } catch (error) {
        console.error("Error processing request:", error);
        return { statusCode: 400, headers: headers, body: JSON.stringify({ status: "ERROR", message: error.message }) };
    }
};